const google = require('./google');
const cloudflare = require('./cloudflare');
const sarvam = require('./sarvam');
const providerManager = require('../utils/providerManager');

const REGISTRY = {
    google,
    cloudflare,
    sarvam,
};

// Which capabilities each provider actually supports
const PROVIDER_CAPABILITIES = {
    google: ['audio', 'image', 'text'],
    cloudflare: ['text'],
    sarvam: ['image', 'text'],
};

function supportsCapability(provider, capability) {
    return (PROVIDER_CAPABILITIES[provider] || []).includes(capability);
}

/**
 * Get the provider instance for a given capability.
 * Handles assignment lookup + fallback + credential rotation.
 */
function getProviderForCapability(capability) {
    const assignment = providerManager.getAssignments()[capability];
    if (!assignment) return null;

    // Try primary provider (skip if it doesn't support the capability)
    let providerName = supportsCapability(assignment.provider, capability) ? assignment.provider : null;
    let creds = providerName ? providerManager.getActiveCredentials(providerName, capability) : [];

    // Fallback chain
    if (creds.length === 0 && assignment.fallback) {
        for (const fb of assignment.fallback) {
            if (!supportsCapability(fb, capability)) continue;
            const fbCreds = providerManager.getActiveCredentials(fb, capability);
            if (fbCreds.length > 0) {
                providerName = fb;
                creds = fbCreds;
                break;
            }
        }
    }

    if (!providerName || !REGISTRY[providerName] || creds.length === 0) return null;
    return { provider: REGISTRY[providerName], name: providerName, credential: creds[0] };
}

/**
 * Route a TEXT request to the assigned provider.
 * Returns the raw provider response (caller must handle streaming).
 */
async function routeText(messages, options = {}) {
    const routed = getProviderForCapability('text');
    if (!routed) throw new Error('No text provider available (all credentials exhausted)');

    const { provider, name, credential } = routed;
    try {
        const result = await provider.sendText(credential, messages, { ...options, model: options.model || credential.model });
        providerManager.trackUsage('text', name, credential.id, { requests: 1 });
        return { ...result, credentialId: credential.id, providerName: name };
    } catch (err) {
        if (err.status === 429 || err.status === 401 || err.status === 403) {
            providerManager.rotateCredential('text', name, credential.id);
            // Retry once with next credential
            return routeText(messages, options);
        }
        throw err;
    }
}

/**
 * Route an IMAGE request to the assigned provider.
 */
async function routeImage(base64Data, prompt, options = {}) {
    const routed = getProviderForCapability('image');
    if (!routed) throw new Error('No image provider available');

    const { provider, name, credential } = routed;

    // If provider has dedicated sendImageHttp (Google) use it
    if (provider.sendImageHttp) {
        try {
            const result = await provider.sendImageHttp(credential, base64Data, prompt, options.model);
            providerManager.trackUsage('image', name, credential.id, { requests: 1, images: 1 });
            return { ...result, credentialId: credential.id, providerName: name };
        } catch (err) {
            if (err.status === 429 || err.status === 401 || err.status === 403) {
                providerManager.rotateCredential('image', name, credential.id);
                return routeImage(base64Data, prompt, options);
            }
            throw err;
        }
    }

    // For CF/Sarvam, embed image in messages
    const messages = [
        {
            role: 'user',
            content: [
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Data}` } },
                { type: 'text', text: prompt },
            ],
        },
    ];
    // Flatten for providers that don't support multimodal arrays well
    const simpleMessages = [{ role: 'user', content: `[Image attached] ${prompt}` }];

    try {
        const result = await provider.sendImageText(credential, provider.sendImageText.length >= 3 ? messages : simpleMessages, options);
        providerManager.trackUsage('image', name, credential.id, { requests: 1, images: 1 });
        return { ...result, credentialId: credential.id, providerName: name };
    } catch (err) {
        if (err.status === 429 || err.status === 401 || err.status === 403) {
            providerManager.rotateCredential('image', name, credential.id);
            return routeImage(base64Data, prompt, options);
        }
        throw err;
    }
}

/**
 * Route AUDIO input to the assigned provider.
 * For Google this goes to the live session.
 * For others, batches and sends to their STT endpoint.
 */
async function routeAudio(sessionRef, base64Data, options = {}) {
    const routed = getProviderForCapability('audio');
    if (!routed) throw new Error('No audio provider available');

    const { provider, name, credential } = routed;

    if (provider.name === 'google' && sessionRef && sessionRef.current) {
        // Live stream
        await provider.sendAudioChunk(sessionRef.current, base64Data);
        providerManager.trackUsage('audio', name, credential.id, { audioMinutes: 0.01 }); // rough per-chunk
        return { providerName: name, credentialId: credential.id, live: true };
    }

    // Non-live: buffer and transcribe (not ideal for interview but supported)
    // For now, we keep Google always for live audio.
    // If assigned provider doesn't support live audio, the caller should buffer.
    throw new Error(`Provider ${name} does not support live audio streaming`);
}

/**
 * Create a live audio session.
 */
async function createLiveAudioSession(credential, customPrompt, profile, language, callbacks) {
    return google.createLiveSession(credential, customPrompt, profile, language, callbacks);
}

module.exports = {
    REGISTRY,
    getProviderForCapability,
    routeText,
    routeImage,
    routeAudio,
    createLiveAudioSession,
    google,
    cloudflare,
    sarvam,
};
