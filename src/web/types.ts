import type {
  Profile,
  ProxyObject,
  RuleSet,
  SourceMeta,
  TemplateSlot,
  TemplateWithContent,
} from '../shared/schema.ts';

export interface ProfileRef {
  id: string;
  name: string;
}

export interface SourceView extends SourceMeta {
  referencedBy: ProfileRef[];
}

export interface RuleSetView extends RuleSet {
  proxyCount: number;
  referencedBy: ProfileRef[];
}

export interface TemplateView extends TemplateWithContent {
  referencedBy: ProfileRef[];
}

export interface SourceDetailResponse {
  item: SourceMeta;
  proxies?: ProxyObject[];
  detectedSlots?: TemplateSlot[];
  rawYaml?: string | null;
}

export interface AuthStatus {
  needsSetup: boolean;
  authenticated: boolean;
}

export type AppProfile = Profile;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function parseUserInfo(raw?: string): string | null {
  if (!raw) return null;
  const parts: Record<string, number> = {};
  for (const segment of raw.split(';')) {
    const [k, v] = segment.trim().split('=');
    if (k && v) {
      const num = Number(v);
      if (Number.isFinite(num)) parts[k.trim().toLowerCase()] = num;
    }
  }
  const used = (parts.upload ?? 0) + (parts.download ?? 0);
  const total = parts.total;
  const pieces: string[] = [];
  if (total && total > 0) {
    pieces.push(`${formatBytes(used)} / ${formatBytes(total)}`);
  } else if (used > 0) {
    // 上游未返回 total 或 total=0 时按不限量口径统一为 A / ∞
    pieces.push(`${formatBytes(used)} / ∞`);
  }
  if (parts.expire && parts.expire > 0) {
    pieces.push(`到期 ${new Date(parts.expire * 1000).toLocaleDateString('zh-CN')}`);
  }
  return pieces.length > 0 ? pieces.join(' · ') : null;
}

export function formatTime(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}
