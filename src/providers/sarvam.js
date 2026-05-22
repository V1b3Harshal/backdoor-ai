/**
 * Sarvam AI Provider
 * Supports chat completion (Sarvam 30B / 105B) and vision.
 * Credentials: { apiKey }
 * Base URL: https://api.sarvam.ai
 */
class SarvamProvider {
    constructor() {
        this.name = 'sarvam';
        this.baseUrl = 'https://api.sarvam.ai';
    }

    _headers(credential) {
        return {
            'api-subscription-key': credential.apiKey,
            'Content-Type': 'application/json',
        };
    }

    async sendText(credential, messages, options = {}) {
        const model = options.model || credential.model || 'sarvam-2';
        const url = `${this.baseUrl}/v1/chat/completions`;
        const body = {
            model,
            messages,
            stream: true,
            temperature: options.temperature ?? 0.7,
            max_tokens: options.maxTokens || 1024,
        };

        const response = await fetch(url, {
            method: 'POST',
            headers: this._headers(credential),
            body: JSON.stringify(body),
        });

        if (!response.ok) {
            const errText = await response.text().catch(() => '');
            const err = new Error(`Sarvam AI error ${response.status}: ${errText}`);
            err.status = response.status;
            throw err;
        }

        return { stream: response.body, provider: this.name, model };
    }

    async sendImageText(credential, messages, options = {}) {
        // Sarvam Vision is available via the chat completions endpoint
        // with image content type. If they have a separate vision endpoint,
        // this can be adapted later.
        return this.sendText(credential, messages, options);
    }

    async transcribeAudio(credential, audioBase64, options = {}) {
        const url = `${this.baseUrl}/v1/speech-to-text`;
        // Sarvam expects multipart/form-data or base64 payload depending on endpoint
        // Using their documented base64-friendly approach
        const body = {
            audio: [{ audio_uri: `data:audio/wav;base64,${audioBase64}` }],
            language_code: options.language || 'en-IN',
            model: options.model || 'saaras:v3',
            with_diarization: options.withDiarization || false,
        };

        const response = await fetch(url, {
            method: 'POST',
            headers: this._headers(credential),
            body: JSON.stringify(body),
        });

        if (!response.ok) {
            const errText = await response.text().catch(() => '');
            const err = new Error(`Sarvam STT error ${response.status}: ${errText}`);
            err.status = response.status;
            throw err;
        }

        const json = await response.json();
        // Normalize to array of { speakerId, transcript }
        const results = (json.transcriptions || []).map(t => ({
            speakerId: t.speaker_id || 1,
            transcript: t.transcript || t.text || '',
        }));
        return { results, provider: this.name };
    }

    async *readStream(stream) {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    if (!line.trim() || !line.startsWith('data: ')) continue;
                    const data = line.slice(6);
                    if (data === '[DONE]') return;
                    try {
                        const json = JSON.parse(data);
                        const text = json.choices?.[0]?.delta?.content || '';
                        if (text) yield text;
                    } catch {
                        /* ignore malformed */
                    }
                }
            }
        } finally {
            reader.releaseLock();
        }
    }
}

module.exports = new SarvamProvider();
