#!/usr/bin/env node
import { readFileSync, existsSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { execSync } from 'child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { resolve, dirname, basename, extname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'module';
import { Command } from 'commander';
import puppeteer from 'puppeteer';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Resolve present-md's dist directory via Node module resolution.
// Works whether present-md is installed via file: symlink or npm.
function resolvePresentMdDist(): string {
  try {
    const pkgJson = require.resolve('present-md/package.json');
    return resolve(dirname(pkgJson), 'dist');
  } catch {
    // Fall back to sibling workspace directory
    return resolve(__dirname, '..', '..', 'present-md', 'dist');
  }
}

const presentMdDist = resolvePresentMdDist();

function ensurePresentMd(): void {
  if (existsSync(resolve(presentMdDist, 'parser.js'))) return;

  const cloneTarget = resolve(__dirname, '..', '..', 'present-md');
  console.log('present-md not found. Cloning from GitHub...');
  try {
    execSync(`git clone https://github.com/arpitbbhayani/present-md "${cloneTarget}"`, { stdio: 'inherit' });
    execSync('npm install', { cwd: cloneTarget, stdio: 'inherit' });
    execSync('npm run build', { cwd: cloneTarget, stdio: 'inherit' });
  } catch {
    console.error('Failed to clone and build present-md.');
    process.exit(1);
  }
}

ensurePresentMd();

let parseSlides: (markdown: string) => unknown[];
let generateHtml: (slides: unknown[], title: string, autoFullscreen: boolean, theme: string) => string;

try {
  const parserUrl = pathToFileURL(resolve(presentMdDist, 'parser.js')).href;
  const generateUrl = pathToFileURL(resolve(presentMdDist, 'generate.js')).href;
  const parserMod = await import(parserUrl);
  const generateMod = await import(generateUrl);
  parseSlides = parserMod.parseSlides;
  generateHtml = generateMod.generateHtml;
} catch {
  console.error('Cannot load present-md modules even after cloning. Check the build output above.');
  process.exit(1);
}

const MIME: Record<string, string> = {
  '.html':  'text/html; charset=utf-8',
  '.css':   'text/css',
  '.js':    'application/javascript',
  '.mjs':   'application/javascript',
  '.json':  'application/json',
  '.png':   'image/png',
  '.jpg':   'image/jpeg',
  '.jpeg':  'image/jpeg',
  '.gif':   'image/gif',
  '.svg':   'image/svg+xml',
  '.webp':  'image/webp',
  '.ico':   'image/x-icon',
  '.avif':  'image/avif',
  '.mp4':   'video/mp4',
  '.webm':  'video/webm',
  '.woff':  'font/woff',
  '.woff2': 'font/woff2',
  '.ttf':   'font/ttf',
};

function getMime(fp: string): string {
  return MIME[extname(fp).toLowerCase()] ?? 'application/octet-stream';
}

async function startServer(
  html: string,
  baseDir: string
): Promise<{ port: number; close: () => void }> {
  return new Promise((resolvePort, reject) => {
    const handler = async (req: IncomingMessage, res: ServerResponse) => {
      const decoded = decodeURIComponent((req.url ?? '/').split('?')[0]);

      if (decoded === '/' || decoded === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      const filePath = resolve(baseDir, decoded.replace(/^\//, ''));
      if (!filePath.startsWith(baseDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      try {
        const data = await readFile(filePath);
        res.writeHead(200, { 'Content-Type': getMime(filePath) });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    };

    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolvePort({ port: addr.port, close: () => server.close() });
    });
    server.on('error', reject);
  });
}

// ── CLI ───────────────────────────────────────────────────────────────────────
const program = new Command();

program
  .name('present-md-export')
  .description('Export a present-md markdown presentation to PDF')
  .version('1.0.0')
  .argument('<file>', 'Markdown presentation file')
  .option('-o, --output <path>', 'Output PDF path (default: <file>.pdf)')
  .option('--theme <name>', 'Color theme: dark or light', 'dark')
  .option('--width <px>', 'Slide width in pixels', '1920')
  .option('--height <px>', 'Slide height in pixels', '1080')
  .action(async (
    file: string,
    opts: { output?: string; theme: string; width: string; height: string }
  ) => {
    const absPath = resolve(process.cwd(), file);
    const baseDir = dirname(absPath);
    const title = basename(absPath, extname(absPath));

    let markdown: string;
    try {
      markdown = readFileSync(absPath, 'utf-8');
    } catch {
      console.error(`Cannot read file: ${file}`);
      process.exit(1);
    }

    const slides = parseSlides(markdown);
    if ((slides as unknown[]).length === 0) {
      console.error('No slides found in the file.');
      process.exit(1);
    }

    const theme = opts.theme === 'light' ? 'light' : 'dark';
    const html = generateHtml(slides, title, false, theme);
    const outputPath = opts.output ?? resolve(baseDir, `${title}.pdf`);
    const width = parseInt(opts.width, 10);
    const height = parseInt(opts.height, 10);

    const slideCount = (slides as unknown[]).length;
    console.log(`Exporting ${slideCount} slide${slideCount !== 1 ? 's' : ''} from ${basename(absPath)}...`);

    const server = await startServer(html, baseDir);

    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      await page.setViewport({ width, height, deviceScaleFactor: 1 });

      await page.goto(`http://127.0.0.1:${server.port}`, {
        waitUntil: 'networkidle2',
        timeout: 30000,
      });

      const pdf = await page.pdf({
        width: `${width}px`,
        height: `${height}px`,
        printBackground: true,
        timeout: 60000,
      });

      await writeFile(outputPath, pdf);
      console.log(`Saved: ${outputPath}`);
    } finally {
      await browser.close();
      server.close();
    }
  });

program.parse(process.argv);
