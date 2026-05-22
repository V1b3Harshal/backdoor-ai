const { GoogleGenAI, Modality } = require('@google/genai');
const { getSystemPrompt } = require('../utils/prompts');

class GoogleProvider {
    constructor() {
        this.name = 'google';
    }

    // ─── Live Audio Session (Gemini Native Audio) ──────────────────

    async createLiveSession(credential, customPrompt = '', profile = 'interview', language = 'en-US', callbacks = {}) {
        const client = new GoogleGenAI({
            vertexai: false,
            apiKey: credential.apiKey,
            httpOptions: { apiVersion: 'v1alpha' },
        });

        const systemPrompt = getSystemPrompt(profile, customPrompt, true);

        const session = await client.live.connect({
            model: 'gemini-2.5-flash-native-audio-preview-09-2025',
            callbacks: {
                onopen: callbacks.onOpen || (() => {}),
                onmessage: callbacks.onMessage || (() => {}),
                onerror: callbacks.onError || (() => {}),
                onclose: callbacks.onClose || (() => {}),
            },
            config: {
                responseModalities: [Modality.AUDIO],
                proactivity: { proactiveAudio: true },
                outputAudioTranscription: {},
                tools: [{ googleSearch: {} }],
                inputAudioTranscription: {
                    enableSpeakerDiarization: true,
                    minSpeakerCount: 2,
                    maxSpeakerCount: 2,
                },
                contextWindowCompression: { slidingWindow: {} },
                speechConfig: { languageCode: language },
                systemInstruction: { parts: [{ text: systemPrompt }] },
            },
        });

        return session;
    }

    async sendAudioChunk(session, base64Data) {
        if (!session) return;
        await session.sendRealtimeInput({
            audio: {
                data: base64Data,
                mimeType: 'audio/pcm;rate=24000',
            },
        });
    }

    async sendTextChunk(session, text) {
        if (!session) return;
        await session.sendRealtimeInput({ text: text.trim() });
    }

    async closeLiveSession(session) {
        if (session) {
            try {
                await session.close();
            } catch (e) {}
        }
    }

    // ─── HTTP APIs (Vision & Text fallback) ────────────────────────

    async sendImageHttp(credential, base64Data, prompt, model = 'gemini-2.5-flash') {
        const ai = new GoogleGenAI({ apiKey: credential.apiKey });
        const contents = [{ inlineData: { mimeType: 'image/jpeg', data: base64Data } }, { text: prompt }];

        const response = await ai.models.generateContentStream({ model, contents });
        let fullText = '';
        const chunks = [];
        for await (const chunk of response) {
            const text = chunk.text || '';
            if (text) {
                fullText += text;
                chunks.push(text);
            }
        }
        return { text: fullText, chunks, model, provider: this.name };
    }

    async sendTextHttp(credential, messages, model = 'gemini-2.5-flash') {
        const ai = new GoogleGenAI({ apiKey: credential.apiKey });
        const formatted = messages.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
        }));

        const response = await ai.models.generateContentStream({ model, contents: formatted });
        let fullText = '';
        const chunks = [];
        for await (const chunk of response) {
            const text = chunk.text || '';
            if (text) {
                fullText += text;
                chunks.push(text);
            }
        }
        return { text: fullText, chunks, model, provider: this.name };
    }

    // Alias for unified provider routing
    async sendText(credential, messages, options = {}) {
        return this.sendTextHttp(credential, messages, options.model);
    }

    async sendImageText(credential, messages, options = {}) {
        // GoogleProvider is handled specially in routeImage via sendImageHttp,
        // but provide this alias for any direct usage.
        const prompt =
            Array.isArray(messages) && messages[0]?.content
                ? typeof messages[0].content === 'string'
                    ? messages[0].content
                    : messages[0].content.find(c => c.type === 'text')?.text || ''
                : '';
        const imagePart = Array.isArray(messages) && messages[0]?.content ? messages[0].content.find(c => c.type === 'image_url') : null;
        const base64Data = imagePart?.image_url?.url?.replace(/^data:image\/\w+;base64,/, '') || '';
        return this.sendImageHttp(credential, base64Data, prompt, options.model);
    }
}

module.exports = new GoogleProvider();
