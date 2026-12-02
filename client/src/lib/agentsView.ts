import type { Agent } from '../api';
import { getApiErrorMessage } from './apiErrors';

// Must equal CURRENT_AGENT_VERSION in packages/shared (CommonJS, so the client
// bundle cannot import the value); asserted by agentsView.test.ts.
export const CURRENT_AGENT_VERSION = '1.1.0';

const GEO_CITY_LABELS: Record<string, string> = {
    "Kazan'": 'Казань',
    Moscow: 'Москва',
    'Saint Petersburg': 'Санкт-Петербург',
    Yekaterinburg: 'Екатеринбург',
    Novosibirsk: 'Новосибирск',
    'Nizhniy Novgorod': 'Нижний Новгород',
    'Yuzhno-Sakhalinsk': 'Южно-Сахалинск',
};

export interface AgentAttentionFlags {
    isOnline: boolean;
    isRevoked: boolean;
    isOutdated: boolean;
    versionState: 'CURRENT' | 'OUTDATED' | 'UNKNOWN';
    needsAttention: boolean;
}

export interface AgentSummary {
    total: number;
    online: number;
    outdated: number;
    attention: number;
}

export function getAgentVersionState(version: string | null): AgentAttentionFlags['versionState'] {
    if (!version) return 'UNKNOWN';
    return version === CURRENT_AGENT_VERSION ? 'CURRENT' : 'OUTDATED';
}

export function getAgentVersionLabel(version: string | null): string {
    const state = getAgentVersionState(version);
    if (state === 'UNKNOWN') return 'unknown';
    if (state === 'OUTDATED') return `${version} (expected ${CURRENT_AGENT_VERSION})`;
    return version || CURRENT_AGENT_VERSION;
}

export function formatAgentCity(city: string | null): string | null {
    if (!city) {
        return null;
    }

    return GEO_CITY_LABELS[city] || city.replace(/'+/g, '').trim() || null;
}

export function formatAgentLocation(agent: Agent): string {
    const countryName = agent.lastSeenCountry
        ? new Intl.DisplayNames(['ru', 'en'], { type: 'region' }).of(agent.lastSeenCountry) || agent.lastSeenCountry
        : null;
    const parts = [countryName, formatAgentCity(agent.lastSeenCity)].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : 'Unknown location';
}

export function getAgentAttentionFlags(agent: Agent): AgentAttentionFlags {
    const versionState = getAgentVersionState(agent.agentVersion);
    const isOnline = agent.status === 'ONLINE';

    return {
        isOnline,
        isRevoked: Boolean(agent.revokedAt),
        isOutdated: versionState === 'OUTDATED',
        versionState,
        needsAttention: !isOnline || Boolean(agent.revokedAt) || versionState === 'OUTDATED',
    };
}

export function getAgentPriority(agent: Agent): number {
    const flags = getAgentAttentionFlags(agent);
    if (flags.isRevoked) return 0;
    if (!flags.isOnline) return 1;
    if (flags.isOutdated) return 2;
    return 3;
}

export function sortAgentsForAttention(agents: Agent[]): Agent[] {
    return [...agents].sort((left, right) => {
        const priorityDiff = getAgentPriority(left) - getAgentPriority(right);
        if (priorityDiff !== 0) {
            return priorityDiff;
        }

        return new Date(right.lastSeen).getTime() - new Date(left.lastSeen).getTime();
    });
}

export function summarizeAgents(agents: Agent[]): AgentSummary {
    return agents.reduce((acc, agent) => {
        const flags = getAgentAttentionFlags(agent);
        acc.total += 1;
        if (flags.isOnline) acc.online += 1;
        if (flags.isOutdated) acc.outdated += 1;
        if (flags.needsAttention) acc.attention += 1;
        return acc;
    }, { total: 0, online: 0, outdated: 0, attention: 0 });
}

export function getAgentApiErrorMessage(error: unknown, fallback: string): string {
    return getApiErrorMessage(error, fallback);
}

const DEFAULT_SERVER_URL = 'https://your-uptime-host.example.com';
const AGENT_RELEASE_BASE = 'https://github.com/kursov-git/uptime-monitor-v2/releases/download';
const AGENT_RAW_BASE = 'https://raw.githubusercontent.com/kursov-git/uptime-monitor-v2';
const ENCRYPTION_KEY_PLACEHOLDER = '<same-64-hex-ENCRYPTION_KEY-as-control-plane>';

export function buildAgentEnvSnippet(serverUrl: string, token: string): string {
    return `MAIN_SERVER_URL=${serverUrl || DEFAULT_SERVER_URL}
AGENT_TOKEN=${token}
ENCRYPTION_KEY_1=${ENCRYPTION_KEY_PLACEHOLDER}`;
}

/** Recommended path: repository checkout + scripts/install-agent.sh (native Rust agent). */
export function buildAgentInstallScript(serverUrl: string, token: string): string {
    return `git clone https://github.com/kursov-git/uptime-monitor-v2.git
cd uptime-monitor-v2
sudo MAIN_SERVER_URL="${serverUrl || DEFAULT_SERVER_URL}" \\
AGENT_TOKEN="${token}" \\
ENCRYPTION_KEY_1="${ENCRYPTION_KEY_PLACEHOLDER}" \\
bash scripts/install-agent.sh`;
}

/** Manual path without a checkout: release binary (x86_64) + env file + systemd unit. */
export function buildAgentSystemdSnippet(serverUrl: string, token: string): string {
    const tag = `agent-rs-v${CURRENT_AGENT_VERSION}`;
    return `curl -fsSLO ${AGENT_RELEASE_BASE}/${tag}/uptime-agent-rs-x86_64
curl -fsSLO ${AGENT_RELEASE_BASE}/${tag}/uptime-agent-rs-x86_64.sha256
sha256sum -c uptime-agent-rs-x86_64.sha256
sudo install -m 0755 uptime-agent-rs-x86_64 /usr/local/bin/uptime-agent-rs
sudo install -m 0600 /dev/null /etc/uptime-agent-rs.env
sudo tee /etc/uptime-agent-rs.env >/dev/null <<'ENV'
MAIN_SERVER_URL=${serverUrl || DEFAULT_SERVER_URL}
AGENT_TOKEN=${token}
ENCRYPTION_KEY_1=${ENCRYPTION_KEY_PLACEHOLDER}
ENV
sudo curl -fsSL -o /etc/systemd/system/uptime-agent-rs.service \\
  ${AGENT_RAW_BASE}/${tag}/deployment/agent/uptime-agent-rs.service
sudo systemctl daemon-reload
sudo systemctl enable --now uptime-agent-rs`;
}
