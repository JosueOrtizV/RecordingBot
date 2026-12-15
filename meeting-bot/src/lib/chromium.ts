import { Browser, BrowserContext, Page } from 'playwright';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import config from '../config';
import { getCorrelationIdLog } from '../util/logger';

const stealthPlugin = StealthPlugin();
stealthPlugin.enabledEvasions.delete('iframe.contentWindow');
stealthPlugin.enabledEvasions.delete('media.codecs');
chromium.use(stealthPlugin);

export type BotType = 'microsoft' | 'google' | 'zoom';

const externalBrowserContexts = new WeakSet<BrowserContext>();
const browsersWithDisconnectListener = new WeakSet<Browser>();
const GOOGLE_VIEWPORT_SIZE = { width: 1280, height: 720 };
const GOOGLE_WINDOW_SIZE = { width: GOOGLE_VIEWPORT_SIZE.width, height: GOOGLE_VIEWPORT_SIZE.height + 80 };

export function isExternalBrowserContext(context?: BrowserContext | null): boolean {
  return Boolean(context && externalBrowserContexts.has(context));
}

async function resizeBrowserWindow(page: Page, size: { width: number; height: number }, correlationId: string) {
  const log = getCorrelationIdLog(correlationId);

  try {
    const client = await page.context().newCDPSession(page);
    const { windowId } = await client.send('Browser.getWindowForTarget');
    await client.send('Browser.setWindowBounds', {
      windowId,
      bounds: {
        windowState: 'normal',
        left: 0,
        top: 0,
        width: size.width,
        height: size.height,
      },
    });
  } catch (err: any) {
    console.warn(`${log} Unable to resize Chrome window through CDP`, err?.message ?? err);
  }
}

function attachBrowserErrorHandlers(browser: Browser | null, context: BrowserContext, page: Page, correlationId: string) {
  const log = getCorrelationIdLog(correlationId);

  if (browser && !browsersWithDisconnectListener.has(browser)) {
    browsersWithDisconnectListener.add(browser);
    browser.on('disconnected', () => {
      console.log(`${log} Browser has disconnected!`);
    });
  }

  context.on('close', () => {
    console.log(`${log} Browser has closed!`);
  });

  page.on('crash', (crashedPage) => {
    console.error(`${log} Page has crashed! ${crashedPage?.url()}`);
  });

  page.on('close', (closedPage) => {
    console.log(`${log} Page has closed! ${closedPage?.url()}`);
  });
}

async function openExternalGooglePage(
  browser: Browser,
  correlationId: string,
  storageStateOverride?: any
): Promise<Page> {
  const storageStateOption =
    storageStateOverride === null
      ? undefined
      : storageStateOverride !== undefined
        ? storageStateOverride
        : config.googleChromeStorageStatePath;

  const context = await browser.newContext({
    viewport: GOOGLE_VIEWPORT_SIZE,
    ignoreHTTPSErrors: true,
    ...(storageStateOption ? { storageState: storageStateOption } : {}),
  });
  externalBrowserContexts.add(context);

  const page = await context.newPage();
  await resizeBrowserWindow(page, GOOGLE_WINDOW_SIZE, correlationId);
  await page.setViewportSize(GOOGLE_VIEWPORT_SIZE);
  attachBrowserErrorHandlers(browser, context, page, correlationId);

  return page;
}

/**
 * Switch an active external CDP page to a fresh context with a different auth mode
 * (authenticated <-> anonymous fallback). Keep the SAME context across same-mode retries.
 */
export async function switchExternalBrowserContext(
  currentPage: Page,
  correlationId: string,
  storageStateOverride: any
): Promise<Page | null> {
  const currentContext = currentPage.context();
  const browser = currentContext?.browser();
  if (!isExternalBrowserContext(currentContext) || !browser || !browser.isConnected()) {
    return null;
  }

  await currentPage.close().catch(() => {});
  await currentContext.close().catch(() => {});

  return await openExternalGooglePage(browser, correlationId, storageStateOverride);
}

export async function openTemporaryVerificationPage(
  cdpUrl: string,
  storageState: any,
  correlationId: string
): Promise<Page> {
  const browser = await launchBrowserWithTimeout(
    async () => await chromium.connectOverCDP(cdpUrl),
    30000,
    correlationId
  );
  return await openExternalGooglePage(browser, correlationId, storageState);
}

async function launchBrowserWithTimeout(launchFn: () => Promise<Browser>, timeoutMs: number, correlationId: string): Promise<Browser> {
  let timeoutId: NodeJS.Timeout;
  let finished = false;

  return new Promise((resolve, reject) => {
    // Set up timeout
    timeoutId = setTimeout(() => {
      if (!finished) {
        finished = true;
        reject(new Error(`Browser launch timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    // Start launch
    launchFn()
      .then(result => {
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          console.log(`${getCorrelationIdLog(correlationId)} Browser launch function success!`);
          resolve(result);
        }
      })
      .catch(err => {
        console.error(`${getCorrelationIdLog(correlationId)} Error launching browser`, err);
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          reject(err);
        }
      });
  });
}

async function launchPersistentContextWithTimeout(launchFn: () => Promise<BrowserContext>, timeoutMs: number, correlationId: string): Promise<BrowserContext> {
  let timeoutId: NodeJS.Timeout;
  let finished = false;

  return new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => {
      if (!finished) {
        finished = true;
        reject(new Error(`Persistent browser launch timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    launchFn()
      .then(result => {
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          console.log(`${getCorrelationIdLog(correlationId)} Persistent browser launch function success!`);
          resolve(result);
        }
      })
      .catch(err => {
        console.error(`${getCorrelationIdLog(correlationId)} Error launching persistent browser`, err);
        if (!finished) {
          finished = true;
          clearTimeout(timeoutId);
          reject(err);
        }
      });
  });
}

async function createBrowserContext(
  url: string,
  correlationId: string,
  botType: BotType = 'google',
  customCdpUrl?: string,
  storageStateOverride?: any
): Promise<Page> {
  const size = { width: 1280, height: 720 };
  const browserWindowSize = { width: size.width, height: size.height + 80 };

  // Google Meet is sensitive to browser fingerprinting before admission. Keep
  // its launch close to normal Chrome and reserve recording-heavy flags for
  // platforms that need them.
  const firstRunSuppressionArgs: string[] = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-first-run-ui',
    '--disable-default-browser-promo',
    '--disable-default-apps',
  ];

  const googleBrowserArgs: string[] = [
    ...firstRunSuppressionArgs,
    '--no-sandbox',
    '--disable-setuid-sandbox',
    `--window-size=${browserWindowSize.width},${browserWindowSize.height}`,
    '--auto-accept-this-tab-capture',
    '--autoplay-policy=no-user-gesture-required',
  ];

  const recordingBrowserArgs: string[] = [
    ...firstRunSuppressionArgs,
    '--enable-usermedia-screen-capturing',
    '--allow-http-screen-capture',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-web-security',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    `--window-size=${browserWindowSize.width},${browserWindowSize.height}`,
    '--auto-accept-this-tab-capture',
    '--enable-features=MediaRecorder',
    '--enable-audio-service-out-of-process',
    '--autoplay-policy=no-user-gesture-required',
  ];

  // Fake device args - only for Microsoft Teams
  // Teams needs fake devices to interact with pre-join screen toggles,
  // but actual recording is done via ffmpeg (X11 + PulseAudio)
  const fakeDeviceArgs: string[] = [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
  ];

  // Google Meet and Zoom use browser-based recording (getDisplayMedia + MediaRecorder)
  // and don't need fake devices:
  // - Google Meet: clicks "Continue without microphone and camera"
  // - Zoom: expects "Cannot detect your camera/microphone" notifications
  const browserArgs = botType === 'google'
    ? googleBrowserArgs
    : botType === 'microsoft'
      ? [...recordingBrowserArgs, ...fakeDeviceArgs]
      : recordingBrowserArgs;
  const ignoreDefaultArgs = botType === 'google'
    ? ['--mute-audio', '--enable-automation']
    : ['--mute-audio'];

  // Teams-specific display args: kiosk mode prevents address bar from showing in ffmpeg recording
  // Google Meet and Zoom don't need this since they use tab capture (getDisplayMedia)
  const displayArgs = botType === 'microsoft'
    ? ['--kiosk', '--start-maximized']
    : [];

  console.log(`${getCorrelationIdLog(correlationId)} Launching browser for ${botType} bot (fake devices: ${botType === 'microsoft'})`);

  const contextOptions = {
    ...(botType !== 'google' ? {
      permissions: ['camera', 'microphone'],
    } : {}),
    viewport: size,
    ignoreHTTPSErrors: true,
    // Record video only in development for debugging. Keep Google Meet's
    // anonymous admission context close to a regular incognito tab.
    ...(process.env.NODE_ENV === 'development' && botType !== 'google' && {
      recordVideo: {
        dir: './debug-videos/',
        size: size,
      },
    }),
  };

  const effectiveCdpUrl = customCdpUrl || config.googleChromeCdpUrl;
  if (botType === 'google' && effectiveCdpUrl) {
    console.log(`${getCorrelationIdLog(correlationId)} Connecting Google bot to external Chrome`, {
      cdpUrl: effectiveCdpUrl,
    });

    const browser = await launchBrowserWithTimeout(
      async () => await chromium.connectOverCDP(effectiveCdpUrl!),
      60000,
      correlationId
    );

    const page = await openExternalGooglePage(browser, correlationId, storageStateOverride);

    console.log(`${getCorrelationIdLog(correlationId)} External Chrome connected successfully!`);

    return page;
  }

  if (botType === 'google' && config.googleChromeUserDataDir) {
    console.log(`${getCorrelationIdLog(correlationId)} Launching Google bot with persistent Chrome profile`, {
      userDataDir: config.googleChromeUserDataDir,
    });

    const context = await launchPersistentContextWithTimeout(
      async () => await chromium.launchPersistentContext(config.googleChromeUserDataDir!, {
        ...contextOptions,
        headless: false,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: [
          ...browserArgs,
          ...displayArgs,
        ],
        ignoreDefaultArgs,
        executablePath: config.chromeExecutablePath,
      }),
      60000,
      correlationId
    );

    const page = context.pages()[0] ?? await context.newPage();
    await resizeBrowserWindow(page, browserWindowSize, correlationId);
    await page.setViewportSize(size);
    attachBrowserErrorHandlers(context.browser(), context, page, correlationId);

    console.log(`${getCorrelationIdLog(correlationId)} Persistent browser launched successfully!`);

    return page;
  }

  const browser = await launchBrowserWithTimeout(
    async () => await chromium.launch({
      headless: false,
      // Don't let Playwright install its own SIGTERM/SIGINT/SIGHUP handlers — they
      // close the browser immediately when the node process receives a signal, which
      // breaks our graceful shutdown (we want the in-flight recording to finish).
      // The app explicitly calls browser.close() when the recording is done.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: [
        ...browserArgs,
        ...displayArgs,
      ],
      ignoreDefaultArgs,
      executablePath: config.chromeExecutablePath,
    }),
    60000,
    correlationId
  );

  const effectiveStorageState =
    storageStateOverride === null
      ? undefined
      : storageStateOverride !== undefined
        ? storageStateOverride
        : config.googleChromeStorageStatePath;

  const context = await browser.newContext({
    ...contextOptions,
    ...(effectiveStorageState && botType === 'google' ? {
      storageState: effectiveStorageState,
    } : {}),
  });

  // Grant permissions so Teams will play audio (Teams requires this unlike Google Meet)
  if (botType !== 'google') {
    await context.grantPermissions(['microphone', 'camera'], { origin: url });
  }

  const page = await context.newPage();

  // Attach common error handlers
  attachBrowserErrorHandlers(browser, context, page, correlationId);

  console.log(`${getCorrelationIdLog(correlationId)} Browser launched successfully!`);

  return page;
}

export default createBrowserContext;
