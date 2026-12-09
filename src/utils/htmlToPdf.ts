import puppeteer, { Browser, LaunchOptions } from 'puppeteer';
import fs from 'fs';
import path from 'path';

let cachedChromeExecutable: string | null | undefined = undefined;
let sharedBrowserPromise: Promise<Browser> | null = null;

/**
 * Recursively scans directory for a Chrome/Chromium executable binary
 */
function scanForChromeBinary(dir: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = scanForChromeBinary(full);
        if (found) return found;
      } else if (entry.isFile()) {
        const name = entry.name.toLowerCase();
        if (name === 'chrome' || name === 'chrome.exe' || name === 'chromium') {
          return full;
        }
      }
    }
  } catch {}
  return undefined;
}

/**
 * Searches for known Chrome / Chromium binaries once and caches the result.
 */
async function findSystemChromeExecutable(): Promise<string | undefined> {
  if (cachedChromeExecutable !== undefined) {
    return cachedChromeExecutable || undefined;
  }

  // 1. Check env vars first
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_BIN || process.env.CHROME_PATH;
  if (envPath && fs.existsSync(envPath)) {
    cachedChromeExecutable = envPath;
    return envPath;
  }

  // 2. Try Puppeteer default executable path
  try {
    const defaultPathOrPromise = puppeteer.executablePath();
    const defaultPath = typeof (defaultPathOrPromise as any)?.then === 'function'
      ? await defaultPathOrPromise
      : defaultPathOrPromise;
    if (typeof defaultPath === 'string' && fs.existsSync(defaultPath)) {
      cachedChromeExecutable = defaultPath;
      return defaultPath;
    }
  } catch {}

  // 3. Scan project-local and platform cache directories
  const searchDirs = [
    path.join(process.cwd(), '.cache', 'puppeteer'),
    path.join(__dirname, '..', '..', '.cache', 'puppeteer'),
    '/opt/render/.cache/puppeteer',
    path.join(process.env.HOME || '', '.cache', 'puppeteer'),
  ];

  for (const dir of searchDirs) {
    const scanned = scanForChromeBinary(dir);
    if (scanned) {
      cachedChromeExecutable = scanned;
      return scanned;
    }
  }

  // 4. Standard Linux distribution binaries
  const standardBinaries = [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];

  for (const candidate of standardBinaries) {
    if (candidate && fs.existsSync(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          cachedChromeExecutable = candidate;
          return candidate;
        }
      } catch {}
    }
  }

  cachedChromeExecutable = null;
  return undefined;
}

/**
 * Reuses a warm singleton Chromium instance to avoid expensive per-request cold launches.
 */
async function getSharedBrowser(): Promise<Browser> {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = (async () => {
      const isWin = process.platform === 'win32';
      const args = [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
      ];
      if (!isWin) {
        args.push('--no-zygote');
      }

      const options: LaunchOptions = {
        headless: true,
        args,
      };

      const systemPath = await findSystemChromeExecutable();
      if (systemPath) {
        options.executablePath = systemPath;
      }

      const browser = await puppeteer.launch(options);
      browser.on('disconnected', () => {
        sharedBrowserPromise = null;
      });
      return browser;
    })().catch((err) => {
      sharedBrowserPromise = null;
      throw err;
    });
  }
  return sharedBrowserPromise;
}

export async function closeSharedBrowser(): Promise<void> {
  if (!sharedBrowserPromise) return;
  try {
    const browser = await sharedBrowserPromise;
    await browser.close();
  } catch {}
  sharedBrowserPromise = null;
}

/**
 * Converts an HTML string to a PDF Buffer using headless Chromium (puppeteer).
 * The resulting buffer is a valid PDF file suitable for email attachments.
 */
export async function htmlToPdfBuffer(html: string): Promise<Buffer> {
  let browser: Browser;
  try {
    browser = await getSharedBrowser();
  } catch {
    sharedBrowserPromise = null;
    browser = await getSharedBrowser();
  }

  const page = await browser.newPage();

  try {
    // Wait for DOM/resources to load and fonts to finish settling
    await page.setContent(html, { waitUntil: 'load', timeout: 30000 });
    await page.evaluate(() => (document as any).fonts?.ready).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));

    // Generate A4 PDF matching the @page { size: A4; margin: 8mm } in the template
    const pdfBuffer = await page.pdf({
      format: 'A4',
      margin: { top: '8mm', right: '8mm', bottom: '8mm', left: '8mm' },
      printBackground: true,
    });

    return Buffer.from(pdfBuffer);
  } finally {
    await page.close().catch(() => {});
  }
}
