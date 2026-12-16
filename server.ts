import { registerChessComparison } from './chessComparison.ts';
import { monitorVoiceAccess, verifyVoiceUser } from './voiceAuth.ts';
import { requireUser } from './serverSecurity.ts';
import { processGeminiAudio } from './geminiVoice.ts';
import { createVoiceServer, pronunciationRequest } from './voiceEngine.ts';
import { registerVoiceComparison } from './voiceComparison.ts';
import { registerChiikawa } from './chiikawa.ts';
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import http from "http";
import dotenv from "dotenv";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

let aiClient: GoogleGenAI | null = null;

function getAi(): GoogleGenAI {
  if (!aiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      console.warn("GEMINI_API_KEY is missing! AI features will fail.");
    }
    aiClient = new GoogleGenAI({ apiKey: key || "dummy_key_to_prevent_crash" });
  }
  return aiClient;
}

// Cancel the actual SDK request before retrying. A disconnected client must not keep
// paid work running while its admission slot is available for another request.
async function fetchWithBackoff(fn: (signal: AbortSignal) => Promise<any>, signal: AbortSignal, retries = 3, delayMs = 1000, timeoutMs = 45000) {
  for (let i = 0; i < retries; i++) {
    signal.throwIfAborted();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      return await fn(AbortSignal.any([signal, deadline.signal]));
    } catch (e: any) {
      signal.throwIfAborted();
      const retryable = deadline.signal.aborted || [429, 503].includes(e?.status) || /429|503|Timeout/.test(e?.message || '');
      if (i === retries - 1 || !retryable) throw e;
    } finally { clearTimeout(timer); }
    await new Promise(resolve => setTimeout(resolve, delayMs));
    delayMs *= 2;
  }
}

function requestSignal(res: express.Response): AbortSignal {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return controller.signal;
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
  registerVoiceComparison(server, wss, {
    productionVoice: createVoiceServer({ guide: async (turn, translation, signal) => {
      const response = await getAi().models.generateContent(pronunciationRequest(turn, translation, signal));
      const value = JSON.parse(response.text ?? '{}').pronunciation;
      return typeof value === 'string' ? value : '';
    } }),
    runGemini: (msg, send, options) => processGeminiAudio(msg, {
      generate: request => getAi().models.generateContentStream(request), send,
    }, options),
  });

  // Map to hold live sessions
  const sessions = new Map<WebSocket, any>();

  wss.on("connection", (clientWs, req) => {
    // Invalid frames are connection errors; never let one terminate the server process.
    clientWs.on('error', () => clientWs.terminate());
    const lifetime = new AbortController();
    let pending = 0;
    let socketUid: string | undefined, latestToken = '';
    let stopAccessChecks: (() => void) | undefined;
    let windowStart = Date.now(), messageCount = 0;
    const idle = setTimeout(() => clientWs.close(1008, 'AUTH_REQUIRED'), 15000);
    clientWs.on('close', () => { lifetime.abort(); clearTimeout(idle); stopAccessChecks?.(); });
    let session: any = null;

    let isClosing = false;
    
    clientWs.on("message", async (data) => {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        clientWs.close(1007, 'INVALID_MESSAGE'); return;
      }

      if (!msg || !['process_audio', 'process_text'].includes(msg.type)) { clientWs.close(1008, 'INVALID_MESSAGE'); return; }
      if (Date.now() - windowStart >= 60000) { windowStart = Date.now(); messageCount = 0; }
      if (pending >= 8 || ++messageCount > 120) { clientWs.close(1008, 'TOO_MANY_REQUESTS'); return; }
      pending++;
      let uid: string;
      try { uid = await verifyVoiceUser(msg.token); }
      catch { pending--; clientWs.close(1008, 'AUTH_REQUIRED'); return; }
      if (clientWs.readyState !== WebSocket.OPEN) { pending--; return; }
      if (socketUid && uid !== socketUid) { pending--; clientWs.close(1008, 'AUTH_REQUIRED'); return; }
      latestToken = msg.token;
      if (!stopAccessChecks) {
        socketUid = uid;
        stopAccessChecks = monitorVoiceAccess(() => verifyVoiceUser(latestToken), uid, () => { lifetime.abort(); clientWs.close(1008, 'AUTH_REQUIRED'); });
      }
      delete msg.token;
      clearTimeout(idle);
      const state = sessions.get(clientWs) || { processPromise: Promise.resolve() };
      sessions.set(clientWs, state);

      if (msg.type === "process_audio") {
        state.processPromise = state.processPromise.then(async () => {
          if (clientWs.readyState !== WebSocket.OPEN) return;
          if (state?.session) {
            state.session = null;
          }
          
          await processGeminiAudio(msg, {
            generate: request => fetchWithBackoff(signal => getAi().models.generateContentStream({ ...request, config: { ...request.config, abortSignal: signal } }), lifetime.signal),
            send: event => { if (clientWs.readyState === WebSocket.OPEN) clientWs.send(JSON.stringify(event)); },
          }, { signal: lifetime.signal });
        }).catch(e => console.error("Process Audio Promise Error")).finally(() => { pending--; });
      } else if (msg.type === "process_text") {
        state.processPromise = state.processPromise.then(async () => {
          if (clientWs.readyState !== WebSocket.OPEN) return;
          if (state?.session) {
            state.session = null;
          }
          
          const codeMap: Record<string, string> = {
            "ko": "Korean",
            "en": "English",
            "ja": "Japanese",
            "es": "Spanish",
            "zh": "Chinese",
            "fr": "French",
            "de": "German",
            "it": "Italian",
            "nl": "Dutch"
          };
          const rawTarget = msg.targetLanguageCode || "Korean";
          const targetLang = codeMap[rawTarget.toLowerCase()] || rawTarget;
          const role = msg.role;
          const ttsEnabled = msg.ttsEnabled !== false;
          
          const foreignerLangCode = msg.foreignerLang || "en";
          const foreignerLangName = codeMap[foreignerLangCode.toLowerCase()] || "English";
          const sourceLang = role === "user" ? "Korean" : foreignerLangName;

          try {
            const ai = getAi();
            
            // immediately echo back the input transcription
            clientWs.send(JSON.stringify({
              role,
              inputTranscription: msg.text,
              partial: true
            }));

            let responseStream;
          
            // Processing text directly
            let systemPrompt = `You are an expert conversational translator. 
The input text is written in ${sourceLang}.
Translate the given text from ${sourceLang} to ${targetLang} in a casually polite tone. 

CRITICAL TRANSLATION RULES:
1. You MUST translate the text into the target language (${targetLang}).
2. The translation MUST sound completely natural to a native speaker of the target language (e.g., Japanese for Japanese, Korean for Korean, American for English, etc.). Ensure the tone, phrasing, grammar, and vocabulary are localized and authentic. You MUST completely rewrite the sentence to fit the natural grammar and expressions of the target language, avoiding literal or word-for-word translations.
3. If the target language is Korean, you MUST translate like a professional human translator (전문 번역가). Completely eliminate unnatural "translationese" (번역투) and excessive passive voice (피동 표현). Instead of literal structures like "~한다고 알려져 있다", "~의 증가가 확인되었다", or "~하다고 여겨진다", you MUST proactively rephrase sentences into active, natural Korean structures (e.g., "~라고 합니다", "증가했습니다", "~라고 생각합니다"). Adjust particles (조사, e.g., 은/는/이/가/을/를), word order, and verbs to flow perfectly and idiomatically as if originally written in Korean. Do not just replace words; restructure the entire sentence if necessary to ensure the highest translation quality.
4. You MUST write the translation using the NATIVE writing system of the target language (${targetLang}).
   - If the target language is Japanese, you MUST write the translation in Japanese characters (Kanji, Hiragana, Katakana) like "라도, 이거 냉정하게 생각하면" -> "でも、これ冷静に考えると".
   - If the target language is English or Spanish, you MUST write the translation in the Latin alphabet like "But, thinking about this calmly".
   - If the target language is Chinese, you MUST write the translation in Chinese characters (Hanzi) like "但是，冷静地想一想".
   - If the target language is Korean, you MUST write the translation in Korean Hangul like "하지만, 이걸 냉정하게 생각하면".
4. ABSOLUTELY FORBIDDEN: Do NOT write the target language translation using Korean Hangul pronunciation (e.g., do NOT write "데모, 코레..." in the Japanese translation slot). Hangul pronunciation is ONLY allowed in the [Pronunciation Guide] slot.
5. Do NOT output the original ${sourceLang} text in the Translation slot. The original text and the translation MUST be in their respective languages and must be completely distinct (unless they are exact names or loanwords).
6. If the input is already in the target language ${targetLang}, then transcription and translation can be identical, but if the input is in ${sourceLang}, the translation slot MUST be in ${targetLang}.

CRITICAL OUTPUT FORMAT REQUIREMENTS:
Output a valid JSON object and nothing else.
Format:
{
  "translation": "[Translated text]",
  "pronunciation": "[Pronunciation Guide]"
}

Pronunciation Guide Rules:
1. If the target language is NOT Korean, write the pronunciation guide in Korean Hangul so a Korean speaker can read it aloud.
   - English / Spanish: Apply stress and liaison (연음). Bold the stressed syllables using markdown bold (**text**). Write exactly as it sounds connected. (e.g., "What are you doing?" -> **와**라유 **두**잉?)
   - Chinese: Add tonal arrows (→, ↗, ↘↗, ↘) after the Hangul to indicate pitch. (e.g., "你好 (Nǐ hǎo)" -> 니↘↗ 하오↘↗)
   - Japanese: Clearly mark long vowels with a dash (-) or tilde (~). (e.g., "ありがとう (Arigatou)" -> 아리가**토**-)
2. If the target language IS Korean, provide the pronunciation guide in the native alphabet of the original speaker's language (e.g., Romaji for Japanese speakers, Pinyin for Chinese speakers, Romanized for English).
   - If pronunciation is not needed at all, leave it empty.
`;
            
            if (msg.opponentText || msg.previousText) {
               systemPrompt += `\n\n--- CONVERSATION CONTEXT ---`;
               if (msg.opponentText) systemPrompt += `\nThe other person recently said: "${msg.opponentText}"`;
               if (msg.previousText) systemPrompt += `\nThe speaker previously said: "${msg.previousText}"`;
               systemPrompt += `\n----------------------------\nEnsure the translation flows naturally as a realistic dialogue response based on this context.`;
            }

            // Restrict the new text model to typed input with speech playback explicitly off.
            // Keep the existing model for spoken output and legacy clients.
            const textOnly = msg.type === "process_text" && msg.ttsEnabled === false &&
              typeof msg.text === "string" && !msg.audio && !msg.audioData;
            responseStream = await fetchWithBackoff(signal => ai.models.generateContentStream({
              model: textOnly ? "gemini-4-hydrogen" : "gemini-3.6-flash",
              config: {
                ...(textOnly ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
                abortSignal: signal,
                systemInstruction: systemPrompt,
                responseMimeType: "application/json"
              },
              contents: [
                {
                  role: "user",
                  parts: [{ text: msg.text }]
                }
              ]
            }), lifetime.signal);

          let bufferStr = "";
          let finalTranscription = msg.text;
          let finalTranslation = "";

          let lastTranslLength = 0;
          let unprocessedTranslationBuffer = "";
          let ttsPromise = Promise.resolve();

          const queueTts = (textToSpeak: string) => {
            if (!ttsEnabled) return;
            ttsPromise = ttsPromise.then(async () => {
              try {
                const ttsStream = await fetchWithBackoff(signal => ai.models.generateContentStream({
                  model: "gemini-3.8-flash-tts",
                  contents: [{ parts: [{ text: textToSpeak }] }],
                  config: {
                    abortSignal: signal,
                    responseModalities: ["AUDIO"],
                    speechConfig: {
                      voiceConfig: {
                        prebuiltVoiceConfig: { voiceName: role === 'foreigner' ? "Puck" : "Kore" },
                      },
                    },
                  },
                }), lifetime.signal);
                for await (const chunk of ttsStream) {
                  const base64Audio = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
                  if (base64Audio) {
                    clientWs.send(JSON.stringify({ role, audio: base64Audio }));
                  }
                }
              } catch (e: any) {
                console.error("TTS Gen Error:");
              }
            });
          };

          for await (const chunk of responseStream) {
            bufferStr += chunk.text;
            
            let currTransl = "";
            let currPronunciation = "";

            const translMatch = bufferStr.match(/"translation"\s*:\s*"((?:[^"\\]|\\.)*)/);
            if (translMatch) currTransl = translMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');

            const pronunMatch = bufferStr.match(/"pronunciation"\s*:\s*"((?:[^"\\]|\\.)*)/);
            if (pronunMatch) currPronunciation = pronunMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
            
            let currTrans = finalTranscription;
            
            finalTranscription = currTrans;
            finalTranslation = currTransl;

            const newlyTranslated = currTransl.slice(lastTranslLength);
            lastTranslLength = currTransl.length;
            
            if (newlyTranslated) {
              unprocessedTranslationBuffer += newlyTranslated;
              const boundaryRegex = /([。！？]+|[.?!]+(?=\s))/;
              while (true) {
                const match = boundaryRegex.exec(unprocessedTranslationBuffer);
                if (match) {
                  const splitIndex = match.index + match[1].length;
                  const sentence = unprocessedTranslationBuffer.slice(0, splitIndex).trim();
                  unprocessedTranslationBuffer = unprocessedTranslationBuffer.slice(splitIndex).trimStart();
                  if (sentence) {
                    queueTts(sentence);
                  }
                } else {
                  break;
                }
              }
            }

            clientWs.send(JSON.stringify({
              role,
              inputTranscription: currTrans.trim(),
              outputTranscription: currTransl.trim(),
              outputPronunciation: currPronunciation.trim(),
              partial: true
            }));
          }

          if (!finalTranslation.trim()) {
            clientWs.send(JSON.stringify({ error: "Could not translate audio", role, turnComplete: true }));
            return;
          }

          if (unprocessedTranslationBuffer.trim() && ttsEnabled) {
            queueTts(unprocessedTranslationBuffer.trim());
          }

          await ttsPromise;
          clientWs.send(JSON.stringify({ role, turnComplete: true }));
          
          // Asynchronously fix typos in the Korean transcription
          if (finalTranscription && msg.role === 'user') { // Assuming 'user' is the one speaking Korean
             const fixTyposAsync = async () => {
               try {
                 const ai = getAi();
                 const fixPrompt = `다음 한국어 문장은 음성 인식된 결과입니다. 문맥을 고려하여 명백한 오타나 인식 오류를 자연스럽게 수정해주세요.\n조건:\n- 어떠한 부가 설명이나 인사말 없이 오직 수정된 텍스트만 출력하세요.\n- 수정할 부분이 없으면 원래 텍스트를 그대로 출력하세요.\n\n텍스트: ${finalTranscription}`;
                 const res = await ai.models.generateContent({
                   model: "gemini-3.6-flash",
                   config: { abortSignal: lifetime.signal },
                   contents: [{ role: "user", parts: [{ text: fixPrompt }] }]
                 });
                 const corrected = res.text?.trim();
                 if (corrected && corrected !== finalTranscription) {
                   clientWs.send(JSON.stringify({ role, originalTranscription: finalTranscription, correctedTranscription: corrected }));
                 }
               } catch (e) {
                 console.error("Typo correction error:");
               }
             };
             fixTyposAsync();
          }

        } catch (e: any) {
          console.error("Pipeline Error:");
          clientWs.send(JSON.stringify({ error: "TRANSLATION_FAILED", role, turnComplete: true }));
        }
      }).catch(e => console.error("Process Promise Error")).finally(() => { pending--; });
    }
    });

    clientWs.on("close", () => {
      sessions.delete(clientWs);
    });
  });

  registerChessComparison(app);
  registerChiikawa(app);
  app.use(cors());
  // Only registered paid handlers accept JSON, after authentication. Leave unrelated requests unparsed.
  const imageJson = express.json({ limit: '50mb' });
  const textJson = express.json({ limit: '256kb' });

  // API Health route
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/api/translate-image", requireUser, imageJson, async (req, res) => {
    try {
      const lifetime = requestSignal(res);
      const { imageParams, targetLang } = req.body; 
      const ai = getAi();
      
      const systemPrompt = `You are an OCR and translation expert. Analyze the image and perform two tasks:

TASK 1: EXHAUSTIVE OCR & TRANSLATION (CRITICAL)
- First select layout_mode: "comic" for actual manga/comic panels and speech balloons; "photo" for ALL other inputs including product packaging, menus, receipts, signs, manuals and documents. An illustration or mascot printed on packaging does NOT make it a comic.
- Group ALL text found in the image into logical paragraph blocks. Keep columns, table rows, nutrition facts, headings, captions and separate labels in separate blocks so that their original layout is preserved. Do not merge an entire table or product back label into one paragraph.
- Never group text across a photo, QR code, barcode, pictogram or logo. Codes and pictograms are not text to erase. If text_regions correspond to separate lines and the original has those same line breaks, preserve their correspondence in translation when natural. Keep numbers, units, warnings and ingredient/allergen names exact; do not substitute a different nutritional quantity or omit fine print.
- You MUST extract and translate EVERY single piece of text visible in the image to ${targetLang}. Do not skip any text, no matter how small or dense.
- The translation MUST sound completely natural to a native speaker of the target language (${targetLang}) (e.g., Japanese for Japanese, Korean for Korean, American for English, etc.). Ensure the tone, phrasing, grammar, and vocabulary are localized and authentic. You MUST completely rewrite the sentence to fit the natural grammar and expressions of the target language, avoiding literal or word-for-word translations.
- If the target language is Korean, you MUST translate like a professional human translator (전문 번역가). Completely eliminate unnatural "translationese" (번역투) and excessive passive voice (피동 표현). Instead of literal structures like "~한다고 알려져 있다", "~의 증가가 확인되었다", or "~하다고 여겨진다", you MUST proactively rephrase sentences into active, natural Korean structures (e.g., "~라고 합니다", "증가했습니다", "~라고 생각합니다"). Adjust particles (조사, e.g., 은/는/이/가/을/를), word order, and verbs to flow perfectly and idiomatically as if originally written in Korean. Do not just replace words; restructure the entire sentence if necessary to ensure the highest translation quality.
- Preserve brand names, product names and other proper nouns using their established target-language name or a natural transliteration. Do not translate a brand literally as an ordinary word (e.g. モナ王 -> 모나왕 in Korean, not "모나의 왕"). Keep identification and background explanations OUT of blocks[].translation.
- Recognize genuine puns, dajare (ダジャレ), homophones, double meanings and wordplay across adjacent dialogue blocks. When a natural target-language pun can preserve the meaning, tone and scene, use it in the translation. Do not force an unrelated joke, change factual details, rename a brand just to rhyme, or invent wordplay where none is supported. If it cannot be carried over naturally, translate the intended meaning faithfully and record the lost wordplay separately in wordplay_notes.
- Never put parenthetical explanations, translator notes, asterisks or note markers in image text. Explanations belong only in extracted_data.brand_notes and extracted_data.wordplay_notes.
- For each paragraph block, provide the \`[ymin, xmin, ymax, xmax]\` coordinates normalized from 0 to 1000 representing the bounding box encompassing the entire paragraph in the original image.
- The box MUST tightly enclose only the original text, never enlarge it to fit the translation. Never merge separate speech balloons, panels, captions or signs.
- For every block provide text_regions: tight rectangles for each original text line/column, in [ymin,xmin,ymax,xmax] coordinates. Include all original glyphs and a tiny background margin, but NEVER include a face, character, speech-balloon outline, panel border, or object outline. Use separate rectangles when artwork separates words. These regions erase the original ink, so precision matters more than combining regions.
- Also provide layout_polygon: 4 to 16 ordered [y,x] points tracing the usable interior of that SAME speech balloon or caption, inset from its outline. This is where translated text will be typeset; it may use empty space around the original text but MUST exclude the balloon tail, faces, characters, props, panel borders, and neighboring balloons. It must be a simple polygon without crossed edges. For labels on objects and sound effects without a balloon, closely trace their original text region instead of borrowing space from nearby artwork.
- For layout_mode "photo", set layout_polygon to []: typesetting will use each original paragraph box. NEVER apply speech-balloon rules to photographs or documents. Coordinates in box and text_regions are ALWAYS [ymin,xmin,ymax,xmax], never [xmin,ymin,xmax,ymax]. For comic polygons every point is [y,x]; a rectangle would be [[ymin,xmin],[ymin,xmax],[ymax,xmax],[ymax,xmin]].
- The translated text must remain at its original location. Do not add reference numbers, footnotes, summaries or separate translation lists. Preserve meaning, emotional tone and punctuation; do not shorten by dropping content just to fit.
- IMPORTANT: Your output MUST be strictly valid JSON. Ensure all double quotes inside strings are escaped as \\\". Ensure all newlines inside strings are escaped as \\n. Do not include trailing commas.

TASK 2: CONTEXT ANALYSIS
- Classify the overall image into one of these categories:
   - "price" (Menu, Receipt, Price tag, Discount notice)
   - "location" (Signboard, Tourist sign, Station name, Map)
   - "product" (Product packaging, cosmetics, medicine, brand)
   - "long_text" (Museum explanation, manual, long notice)
   - "general_info" (Food, landmarks, objects, animals, or images with no text)
   - "none" (If it doesn't fit well)
   
Extract relevant data for any of the fields below that are applicable to the image (you are highly encouraged to extract multiple fields if they apply):
  - "amount": If a price, receipt, menu, or cost is visible, extract the main numeric amount (number).
  - "currency": Standard 3-letter currency code (e.g., "JPY", "USD", "KRW", "EUR") matching the amount.
  - "location_keyword": If and only if a specific physical location, landmark (e.g., "麻布台ヒルズ"), restaurant/store name, station name, or tourist attraction is clearly identified, extract the exact name/noun in its original native language (do not translate to English) optimized for Google Maps. Do not extract generic descriptors or general text. Leave null if no specific physical location is identified.
  - "search_keyword": If any specific brand, product, food/dish name, proper noun, or main subject is identified (other than a physical map location), extract the exact name in its original native language (do not translate to English) optimized for search engines. Leave null if there is no specific product or proper noun.
  - "summary": 
    - If "long_text": provide a structured 3-line summary in ${targetLang}.
    - If "general_info" (or if describing food, objects, animals, landmarks, or the scene): provide a short 1-2 sentence description or identification of the main subject in ${targetLang}.

ADDITIONAL CONTEXT NOTES (apply to ALL categories, including comics and "none"):
- "brand_notes": An array for named brands/products and unfamiliar proper names actually visible or explicitly mentioned in the image. Each item contains "original" (exact source name), "translation" (the name used in the translation), and "explanation" (1-3 short sentences in ${targetLang} explaining what it is, not merely the name's literal meaning). Explain the product/category and maker only when confidently identified from the image or reliable knowledge. Distinguish visible facts from uncertainty; if identity is ambiguous, say it cannot be determined from this image rather than guessing. Do not invent origin stories, ingredients, prices or current availability. Names in dialogue also qualify; deduplicate repeated names. Use [] if there are none.
- "wordplay_notes": An array for genuine wordplay actually found in the source, whether successfully adapted or lost in translation. Each item contains "original" (the source phrase(s) needed to understand the joke), "translation" (the translation actually used in the corresponding blocks), and "explanation" (2-4 short sentences in ${targetLang}). Identify the specific source words/readings, their meanings and the sound or double meaning that connects them; for Japanese, include the relevant reading and a target-language pronunciation aid when helpful. Explain whether/how the translation preserves the joke or what it loses. If the interpretation is uncertain, explicitly label it as a possible interpretation. Do not treat ordinary brand names, sound effects or repeated sounds as proof of a pun. Use [] if there is no supported wordplay.
- These arrays are optional reading behind buttons. Do not copy their explanations into any image block or summary, and do not omit the brand/pun itself from the translation.

Return a strict JSON object with this exact structure:
{
  "layout_mode": "comic" or "photo",
  "blocks": [
    { "original": "string", "translation": "string", "box": [number, number, number, number], "text_regions": [[number, number, number, number]], "layout_polygon": [[number, number]] }
  ],
  "category": "string",
  "extracted_data": {
    "amount": number | null,
    "currency": "string | null",
    "location_keyword": "string | null",
    "search_keyword": "string | null",
    "summary": "string | null",
    "brand_notes": [{ "original": "source name", "translation": "translated name", "explanation": "what it is" }],
    "wordplay_notes": [{ "original": "source phrase(s)", "translation": "actual translated phrase(s)", "explanation": "wordplay and translation explanation" }]
  }
}`;

      const response = await fetchWithBackoff(signal => ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: [{
          role: "user",
          parts: [
            { text: systemPrompt },
            { 
               inlineData: { mimeType: imageParams.mimeType, data: imageParams.data } 
            }
          ]
        }],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          abortSignal: signal,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              layout_mode: { type: Type.STRING, enum: ["comic", "photo"] },
              blocks: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    original: { type: Type.STRING },
                    translation: { type: Type.STRING },
                    box: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                    text_regions: { type: Type.ARRAY, items: { type: Type.ARRAY, items: { type: Type.INTEGER } } },
                    layout_polygon: { type: Type.ARRAY, items: { type: Type.ARRAY, items: { type: Type.INTEGER } } }
                  },
                  required: ["original", "translation", "box", "text_regions", "layout_polygon"]
                }
              },
              category: { type: Type.STRING },
              extracted_data: {
                type: Type.OBJECT,
                properties: {
                  amount: { type: Type.NUMBER, nullable: true },
                  currency: { type: Type.STRING, nullable: true },
                  location_keyword: { type: Type.STRING, nullable: true },
                  search_keyword: { type: Type.STRING, nullable: true },
                  summary: { type: Type.STRING, nullable: true },
                  brand_notes: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        original: { type: Type.STRING },
                        translation: { type: Type.STRING },
                        explanation: { type: Type.STRING }
                      },
                      required: ["original", "translation", "explanation"]
                    }
                  },
                  wordplay_notes: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        original: { type: Type.STRING },
                        translation: { type: Type.STRING },
                        explanation: { type: Type.STRING }
                      },
                      required: ["original", "translation", "explanation"]
                    }
                  }
                },
                required: ["amount", "currency", "location_keyword", "search_keyword", "summary", "brand_notes", "wordplay_notes"]
              }
            },
            required: ["layout_mode", "blocks", "category", "extracted_data"]
          },
          maxOutputTokens: 16384
        }
      }), lifetime);

      if (response?.text) {
          let text = response.text.trim();
          if (text.startsWith('```json')) {
            text = text.substring(7);
          } else if (text.startsWith('```')) {
            text = text.substring(3);
          }
          if (text.endsWith('```')) {
            text = text.substring(0, text.length - 3);
          }
          try {
            const parsed = JSON.parse(text);
            return res.json(parsed);
          } catch (parseError) {
            console.warn("Invalid image translation response");
            throw parseError;
          }
      }
      res.status(500).json({ error: "Failed to process image" });
    } catch(e: any) {
        console.error("Image Translate Error");
        res.status(502).json({ error: "번역 서비스에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요." });
    }
  });

  app.post("/api/tts", requireUser, textJson, async (req, res) => {
    try {
      const lifetime = requestSignal(res);
      const { text } = req.body;
      const ai = getAi();
      const response = await fetchWithBackoff(signal => ai.models.generateContentStream({
        model: 'gemini-3.8-flash-tts',
        contents: [{ parts: [{ text }] }],
        config: {
          abortSignal: signal,
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Kore' },
            },
          },
        },
      }), lifetime);
      // Streaming TTS keeps the existing 24 kHz raw PCM response contract.
      const audioChunks: Buffer[] = [];
      for await (const chunk of response) {
        for (const part of chunk.candidates?.[0]?.content?.parts || []) {
          if (part.inlineData?.data) audioChunks.push(Buffer.from(part.inlineData.data, 'base64'));
        }
      }
      const base64Audio = Buffer.concat(audioChunks).toString('base64');
      if (base64Audio) {
        return res.json({ audio: base64Audio });
      }
      res.status(500).json({ error: "No audio generated" });
    } catch (e: any) {
      console.error("TTS Error:");
      res.status(502).json({ error: "음성을 생성하지 못했습니다. 잠시 후 다시 시도해 주세요." });
    }
  });

  app.post("/api/smart-search", requireUser, textJson, async (req, res) => {
    try {
      const lifetime = requestSignal(res);
      const { category, targetLanguage } = req.body;
      const ai = getAi();
      
      const systemPrompt = `You are a local travel expert. 
The user selected the category: "${category}". 
The destination language is: "${targetLanguage}".

Find the MOST natural, culturally appropriate, and optimal local keyword for this category that locals actually use when searching on Google Maps. 

For example:
- If target is Japanese and category is "현지인 선술집", use "大衆居酒屋" or "立ち飲み".
- If target is French and category is "로컬 대형 마트", use "Hypermarché".
- If target is English and category is "가성비 백반집", use "Greasy spoon" or "Diner".

Return a strict JSON object with this exact structure:
{
  "keyword": "The optimal local keyword in the destination language",
  "explanation": "A very short, 1-line explanation in Korean (e.g., '현지인들이 퇴근 후 들르는 가성비 술집입니다.')"
}`;

      const response = await fetchWithBackoff(signal => ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: [{ role: "user", parts: [{ text: systemPrompt }] }],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          abortSignal: signal,
          responseMimeType: "application/json"
        }
      }), lifetime);

      if (response?.text) {
          const parsed = JSON.parse(response.text);
          return res.json(parsed);
      }
      res.status(500).json({ error: "Failed to generate search keyword" });
    } catch(e: any) {
        console.error("Smart Search Error");
        res.status(502).json({ error: "번역 서비스에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요." });
    }
  });

  const apiError: express.ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) { next(err); return; }
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 413 ? '요청이 너무 큽니다.' : '요청을 처리할 수 없습니다.' });
  };
  app.use('/api', apiError);
  app.use('/api', (_req, res) => { res.sendStatus(404); });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.use((req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    const address = server.address();
    console.log(`Server running on port ${typeof address === "object" ? address?.port : PORT}`);
  });
}

startServer();
