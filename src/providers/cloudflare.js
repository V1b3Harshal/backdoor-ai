/**
 * Cloudflare Workers AI Provider
 * Supports text generation via Kimi K2.6 and other models.
 * Credentials: { accountId, apiToken }
 */
class CloudflareProvider {
    constructor() {
        this.name = 'cloudflare';
        this.baseUrl = 'https://api.cloudflare.com/client/v4/accounts';
    }

    _buildUrl(credential, model) {
        const modelPath = model || '@cf/moonshotai/kimi-k2-6';
        return `${this.baseUrl}/${credential.accountId}/ai/run/${modelPath}`;
    }

    _headers(credential) {
        return {
            Authorization: `Bearer ${credential.apiToken}`,
            'Content-Type': 'application/json',
        };
    }

    async sendText(credential, messages, options = {}) {
        const model = options.model || credential.model || '@cf/moonshotai/kimi-k2-6';
        const url = this._buildUrl(credential, model);
        const body = {
            messages,
            stream: true,
            max_tokens: options.maxTokens || 1024,
            temperature: options.temperature ?? 0.6,
        };

        const response = await fetch(url, {
            method: 'POST',
            headers: this._headers(credential),
            body: JSON.stringify(body),
        });

        if (!response.ok) {
            const errText = await response.text().catch(() => '');
            const err = new Error(`Cloudflare AI error ${response.status}: ${errText}`);
            err.status = response.status;
            throw err;
        }

        return { stream: response.body, provider: this.name, model };
    }

    // Cloudflare Workers AI does not currently offer live audio streaming
    // or inline vision in the same way as Gemini. Images can be sent as
    // base64 in the message content for vision-capable models.
    async sendImageText(credential, messages, options = {}) {
        // Same endpoint; just include image data in messages
        return this.sendText(credential, messages, options);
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
                        const text = json.response || json.choices?.[0]?.delta?.content || '';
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

module.exports = new CloudflareProvider();
