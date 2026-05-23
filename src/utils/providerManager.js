const { BrowserWindow } = require('electron');
const storage = require('../storage');

const CAPABILITIES = ['audio', 'image', 'text'];

// Default daily limits per provider (soft limits for preemptive rotation)
const DEFAULT_LIMITS = {
    google: { requests: 1500, audioMinutes: 60, images: 1500 }, // Gemini free tier approx
    cloudflare: { neurons: 10000 }, // CF Workers AI free tier
    sarvam: { credits: 1000 }, // Sarvam free credits in INR
};

class ProviderManager {
    constructor() {
        this._load();
    }

    // ─── Internal data loading ─────────────────────────────────────

    _load() {
        const data = storage.getProviderData ? storage.getProviderData() : this._legacyLoad();
        this.credentials = data.credentials || {};
        this.assignments = data.assignments || this._defaultAssignments();
        this.usage = data.usage || {};
        this._ensureProviderDefaults();
        this._pruneOldUsage();
    }

    _legacyLoad() {
        // Migrate from old single-key storage on first run
        const googleKey = storage.getApiKey ? storage.getApiKey() : '';
        const creds = {};
        if (googleKey) {
            creds.google = [{ id: 'google-legacy', name: 'Default', apiKey: googleKey, isActive: true, limits: {} }];
        }
        return { credentials: creds, assignments: this._defaultAssignments(), usage: {} };
    }

    _defaultAssignments() {
        return {
            audio: { provider: 'google', mode: 'rotate', fallback: ['google'] },
            image: { provider: 'google', mode: 'rotate', fallback: ['google'] },
            text: { provider: 'google', mode: 'rotate', fallback: ['google'] },
        };
    }

    _ensureProviderDefaults() {
        const defaults = { google: [], cloudflare: [], sarvam: [] };
        for (const p of Object.keys(defaults)) {
            if (!this.credentials[p]) this.credentials[p] = defaults[p];
        }
        this._save();
    }

    _save() {
        if (storage.setProviderData) {
            storage.setProviderData({ credentials: this.credentials, assignments: this.assignments, usage: this.usage });
        }
    }

    _today() {
        return new Date().toISOString().split('T')[0];
    }

    _pruneOldUsage() {
        const today = this._today();
        for (const provider of Object.keys(this.usage)) {
            for (const credId of Object.keys(this.usage[provider] || {})) {
                if (this.usage[provider][credId].date !== today) {
                    delete this.usage[provider][credId];
                }
            }
        }
    }

    _getUsage(provider, credId) {
        if (!this.usage[provider]) this.usage[provider] = {};
        if (!this.usage[provider][credId] || this.usage[provider][credId].date !== this._today()) {
            this.usage[provider][credId] = {
                date: this._today(),
                requests: 0,
                chars: 0,
                audioMinutes: 0,
                images: 0,
                neurons: 0,
                credits: 0,
                exhausted: false,
                warned: false,
            };
        }
        return this.usage[provider][credId];
    }

    // ─── Public API: Credentials ───────────────────────────────────

    getCredentials(provider) {
        return (this.credentials[provider] || []).filter(c => c.isActive !== false);
    }

    getAllCredentials() {
        return { ...this.credentials };
    }

    addCredential(provider, cred) {
        if (!this.credentials[provider]) this.credentials[provider] = [];
        cred.id = cred.id || `${provider}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        cred.isActive = cred.isActive !== false;
        this.credentials[provider].push(cred);
        this._save();
        return cred.id;
    }

    updateCredential(provider, credId, updates) {
        const list = this.credentials[provider] || [];
        const idx = list.findIndex(c => c.id === credId);
        if (idx === -1) return false;
        list[idx] = { ...list[idx], ...updates };
        this._save();
        return true;
    }

    removeCredential(provider, credId) {
        if (!this.credentials[provider]) return false;
        this.credentials[provider] = this.credentials[provider].filter(c => c.id !== credId);
        this._save();
        return true;
    }

    // ─── Public API: Assignments ───────────────────────────────────

    getAssignments() {
        return { ...this.assignments };
    }

    setAssignment(capability, provider, options = {}) {
        if (!CAPABILITIES.includes(capability)) return false;
        this.assignments[capability] = {
            provider,
            mode: options.mode || 'rotate',
            fallback: options.fallback || [provider],
            model: options.model || null,
        };
        this._save();
        return true;
    }

    getAssignedProvider(capability) {
        const assignment = this.assignments[capability];
        if (!assignment) return null;
        // Check if primary has active credentials
        const primaryCreds = this.getActiveCredentials(assignment.provider, capability);
        if (primaryCreds.length > 0) return assignment.provider;
        // Try fallbacks
        for (const fb of assignment.fallback || []) {
            if (this.getActiveCredentials(fb, capability).length > 0) return fb;
        }
        return null;
    }

    // ─── Public API: Credential selection & rotation ───────────────

    getActiveCredentials(provider, capability) {
        const creds = this.getCredentials(provider);
        return creds.filter(c => {
            const usage = this._getUsage(provider, c.id);
            if (usage.exhausted) return false;
            return !this._isOverLimit(provider, c, capability, usage);
        });
    }

    _isOverLimit(provider, cred, capability, usage) {
        if (usage.exhausted) return true;
        const limits = { ...DEFAULT_LIMITS[provider], ...(cred.limits || {}) };
        if (capability === 'audio' && limits.audioMinutes && usage.audioMinutes >= limits.audioMinutes) return true;
        if (capability === 'image' && limits.images && usage.images >= limits.images) return true;
        if (limits.requests && usage.requests >= limits.requests) return true;
        if (limits.neurons && usage.neurons >= limits.neurons) return true; // CF
        if (limits.credits && usage.credits >= limits.credits) return true; // Sarvam
        return false;
    }

    _checkBudgetWarning(provider, credId, usage) {
        if (usage.warned || usage.exhausted) return;
        const limits = { ...DEFAULT_LIMITS[provider], ...(this.credentials[provider]?.find(c => c.id === credId)?.limits || {}) };
        const warnThreshold = 0.8;
        let ratio = null;
        let metric = '';
        if (limits.neurons) {
            ratio = usage.neurons / limits.neurons;
            metric = 'neurons';
        } else if (limits.credits) {
            ratio = usage.credits / limits.credits;
            metric = 'credits';
        } else if (limits.requests) {
            ratio = usage.requests / limits.requests;
            metric = 'requests';
        }
        if (ratio !== null && ratio >= warnThreshold) {
            usage.warned = true;
            this._save();
            this._notifyRenderer('provider-budget-warning', { provider, credId, metric, used: Math.round(ratio * 100) });
            console.log(`[ProviderManager] Budget warning: ${provider}/${credId} at ${Math.round(ratio * 100)}% ${metric}`);
        }
    }

    pickCredential(capability) {
        const provider = this.getAssignedProvider(capability);
        if (!provider) return null;

        const creds = this.getActiveCredentials(provider, capability);
        if (creds.length === 0) {
            // Try fallbacks
            const assignment = this.assignments[capability];
            for (const fb of assignment.fallback || []) {
                if (fb === provider) continue;
                const fbCreds = this.getActiveCredentials(fb, capability);
                if (fbCreds.length > 0) {
                    return { provider: fb, credential: fbCreds[0] };
                }
            }
            return null;
        }

        // Simple round-robin: pick the one with lowest usage today
        const sorted = creds.sort((a, b) => {
            const ua = this._getUsage(provider, a.id).requests;
            const ub = this._getUsage(provider, b.id).requests;
            return ua - ub;
        });
        return { provider, credential: sorted[0] };
    }

    rotateCredential(capability, provider, credId, isTransient = true) {
        const usage = this._getUsage(provider, credId);
        usage.exhausted = true;
        this._save();
        this._notifyRenderer('provider-rotated', { capability, provider, credId, reason: 'quota_exhausted' });
        console.log(`[ProviderManager] Rotated ${provider}/${credId} for ${capability}`);

        if (isTransient) {
            setTimeout(() => {
                const currentUsage = this._getUsage(provider, credId);
                if (currentUsage.exhausted) {
                    currentUsage.exhausted = false;
                    this._save();
                    console.log(`[ProviderManager] Cooldown ended, restored transiently exhausted credential ${provider}/${credId}`);
                }
            }, 30000); // 30 seconds cooldown for transient rate limits
        }
    }

    trackUsage(capability, provider, credId, metric) {
        const usage = this._getUsage(provider, credId);
        usage.requests += metric.requests || 0;
        usage.chars += metric.chars || 0;
        usage.audioMinutes += metric.audioMinutes || 0;
        usage.images += metric.images || 0;
        usage.neurons += metric.neurons || 0;
        usage.credits += metric.credits || 0;
        this._save();
        this._checkBudgetWarning(provider, credId, usage);
    }

    // ─── Helpers ───────────────────────────────────────────────────

    _notifyRenderer(channel, data) {
        const windows = BrowserWindow.getAllWindows();
        if (windows.length > 0) {
            windows[0].webContents.send(channel, data);
        }
    }

    resetDailyUsage() {
        this.usage = {};
        this._save();
    }
}

// Singleton instance
const manager = new ProviderManager();

module.exports = manager;
