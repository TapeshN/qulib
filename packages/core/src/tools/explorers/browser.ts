import { chromium, type Browser } from '@playwright/test';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MS_PLAYWRIGHT_SUBPATHS = [
  ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
  ['chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
  ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  ['chrome-linux', 'chrome'],
  ['chrome-win', 'chrome.exe'],
];

const SYSTEM_CHROMIUM_FALLBACKS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findMsPlaywrightCachedChromium(): string | null {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
  ].filter((p): p is string => Boolean(p));

  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(root)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort((a, b) => {
          const revA = parseInt(a.replace('chromium-', ''), 10);
          const revB = parseInt(b.replace('chromium-', ''), 10);
          return revB - revA;
        });
    } catch {
      continue;
    }

    for (const dir of entries) {
      for (const rel of MS_PLAYWRIGHT_SUBPATHS) {
        const candidate = join(root, dir, ...rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  return null;
}

export function resolveChromiumExecutablePath(): string | null {
  const envOverride = process.env.QULIB_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }

  try {
    const exact = chromium.executablePath();
    if (exact && existsSync(exact)) {
      return exact;
    }
  } catch {
    // Ignore and continue fallback discovery.
  }

  const cached = findMsPlaywrightCachedChromium();
  if (cached) return cached;

  for (const sysPath of SYSTEM_CHROMIUM_FALLBACKS) {
    if (existsSync(sysPath)) {
      return sysPath;
    }
  }

  return null;
}

/**
 * Chromium launch arguments that disable non-proxied UDP / WebRTC ICE egress so
 * target JavaScript cannot bypass Playwright HTTP/WebSocket network firewalls.
 */
export const DEFAULT_CHROMIUM_SECURITY_ARGS = [
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-features=WebRtcHideLocalIpsWithMdns',
  // No QUIC: WebTransport and HTTP/3 ride QUIC, which context.route cannot intercept (workers
  // included, where an init script does not reach).
  '--disable-quic',
] as const;

/**
 * Optional headless Chromium flags enabling simulated camera/microphone devices
 * so WebRTC pre-join device lobbies ("Ready to join?") can be crawled cleanly in
 * automated sessions without interactive OS permission prompts.
 */
export const HEADLESS_WEBRTC_FAKE_MEDIA_ARGS = [
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
] as const;

export interface LaunchBrowserOptions {
  /** Opt-in simulated audio/video devices for headless WebRTC pre-join lobby crawls. */
  enableFakeMediaStream?: boolean;
}

export async function launchBrowser(options?: LaunchBrowserOptions): Promise<Browser> {
  const executablePath = resolveChromiumExecutablePath();
  const args: string[] = [
    ...DEFAULT_CHROMIUM_SECURITY_ARGS,
    ...(options?.enableFakeMediaStream ? HEADLESS_WEBRTC_FAKE_MEDIA_ARGS : []),
  ];
  try {
    return await chromium.launch({
      headless: true,
      args,
      ...(executablePath ? { executablePath } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("Executable doesn't exist") || message.includes('chromium')) {
      throw new Error(
        `Playwright Chromium browser is not installed. Run:\n\n  npx playwright install chromium\n\nThen retry your qulib command. This is a one-time setup step.`
      );
    }
    throw err;
  }
}
