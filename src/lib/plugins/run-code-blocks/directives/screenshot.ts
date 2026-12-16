import { exec as _exec } from 'child_process';
import { Code, Image } from 'mdast';
import mkdirp from 'mkdirp';
import { basename, extname, join, sep } from 'path';
import { ScreenshotOptions, Viewport } from 'puppeteer';
import { JSONObject, JSONValue, Option, assert } from 'ts-std';
import { promisify } from 'util';
import { VFile } from 'vfile';
import Options from '../options';
import parseArgs, { ToBool, optional, required } from '../parse-args';
import Servers from '../servers';
import { restartServer } from './server/start';

const exec = promisify(_exec);

/**
 * The slowest healthy screenshot in CI takes about 20 seconds, Chrome launch included.
 */
const NAVIGATION_TIMEOUT = 60000;
const SERVER_HUNG_EXIT_CODE = 75;
const MAX_SERVER_RESTARTS = 2;
const SERVER_LOG_TAIL_LINES = 50;

function tail(output: Option<string>): string {
  if (!output) {
    return '(No output)';
  }

  return output.split('\n').slice(-SERVER_LOG_TAIL_LINES).join('\n');
}

function isServerHung(error: unknown): error is Error & { stderr: string } {
  return error instanceof Error && (error as { code?: unknown }).code === SERVER_HUNG_EXIT_CODE;
}

async function restartServers(servers: Servers, error: Error & { stderr: string }): Promise<void> {
  console.log(`\n${error.stderr.trimEnd()}\n`);

  for (let server of servers.started()) {
    console.log(
`Restarting server \`${server.id}\`. The last ${SERVER_LOG_TAIL_LINES} lines of its output:

====== STDOUT ======

${tail(server.stdout)}

====== STDERR ======

${tail(server.stderr)}

====================
`
    );

    await restartServer(server);
  }
}

async function runScript(script: string): Promise<void> {
  let p = exec(`node -`);

  p.child.stdin!.write(script, 'utf8');
  p.child.stdin!.end();

  await p;
}

interface Args {
  filename: string;
  alt: string;
  width: number;
  height?: number;
  x?: number;
  y?: number;
  retina?: boolean;
}

function js(v: JSONValue): string {
  return JSON.stringify(v);
}

function compile(steps: string, path: `${string}.png`, args: Args): string {
  let { width, height, x, y, retina } = args;

  let viewport: Viewport & JSONObject = {
    width,
    height: height || 100,
    deviceScaleFactor: retina ? 2 : 1
  };

  let options: ScreenshotOptions & JSONObject;

  if (height === 0) {
    options = {
      path,
      type: 'png',
      fullPage: true
    };
  } else {
    options = {
      path,
      type: 'png',
      clip: {
        width: width!,
        height: height!,
        x: x!,
        y: y!
      }
    };
  }

  let script = [
`const puppeteer = require('puppeteer');
const NAVIGATION_TIMEOUT = ${NAVIGATION_TIMEOUT};
const SERVER_HUNG_EXIT_CODE = ${SERVER_HUNG_EXIT_CODE};
const MAX_NAVIGATION_RETRIES = 6;
const RETRYABLE_NAVIGATION_ERRORS = [
  'net::ERR_CONNECTION_REFUSED',
  'net::ERR_CONNECTION_RESET',
  'net::ERR_ABORTED',
  'ERR_HTTP_RESPONSE_CODE_FAILURE'
];

function retryDelay(attempt) {
  return Math.min(500 * Math.pow(2, attempt), 5000);
}

/**
 * Requests that started but did not finish.
 *
 * When a navigation times out, these show which module the dev server never served.
 */
let pendingRequests = new Map();

function trackRequests(page) {
  pendingRequests = new Map();
  page.on('request', request => pendingRequests.set(request, Date.now()));
  page.on('requestfinished', request => pendingRequests.delete(request));
  page.on('requestfailed', request => pendingRequests.delete(request));
}

/**
 * A healthy page load takes seconds, so a navigation timeout means that the dev server stopped answering.
 *
 * A new page does not help with that, so exit with SERVER_HUNG_EXIT_CODE
 * and let the caller restart the server.
 */
async function exitIfServerHung(error, browser, url) {
  let message = error instanceof Error ? error.message : String(error);

  if (!message.includes('Navigation timeout')) return;

  let now = Date.now();
  let lines = ['Navigation to ' + url + ' timed out after ' + NAVIGATION_TIMEOUT + 'ms.'];

  lines.push('Requests without a finished response: ' + pendingRequests.size);

  for (let [request, startedAt] of pendingRequests) {
    lines.push('  ' + request.method() + ' ' + request.url() + ' (pending for ' + (now - startedAt) + 'ms)');
  }

  console.error(lines.join('\\n'));
  await browser.close();
  process.exit(SERVER_HUNG_EXIT_CODE);
}

async function main() {
  let browser = await puppeteer.launch();
  let page = await browser.newPage();
  trackRequests(page);
  page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT);
  await page.setViewport(${js(viewport)});
`
  ];

  for (let step of steps.split('\n')) {
    if (step === '' || step.startsWith('#')) {
      continue;
    }

    let [action, ...rest] = step.split(/(\s+)/);
    let params = rest.join('').trimStart().split(/,\s*/);

    switch (action) {
      case 'click':
        if (params[1] === 'true') {
          script.push(`  try {`);
          script.push(`    await Promise.all([`);
          script.push(`      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT }),`);
          script.push(`      page.click(${js(params[0])})`);
          script.push(`    ]);`);
          script.push(`  } catch (e) {`);
          script.push(`    await exitIfServerHung(e, browser, page.url());`);
          script.push(`    throw e;`);
          script.push(`  }`);
        } else {
          script.push(`  await page.click(${js(params[0])});`);
        }
        break;
      case 'type':
        script.push(`  await page.type(${js(params[0])}, ${js(params[1])});`);
        break;
      case 'eval':
        script.push(`  await page.evaluate(${js(params[0])});`);
        break;
      case 'visit':
        script.push(`  for (let _attempt = 0; _attempt < MAX_NAVIGATION_RETRIES; _attempt++) {`);
        script.push(`    try {`);
        script.push(`      await page.goto(${js(params[0])}, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT });`);
        script.push(`      break;`);
        script.push(`    } catch (e) {`);
        script.push(`      await exitIfServerHung(e, browser, ${js(params[0])});`);
        script.push(`      let message = e instanceof Error ? e.message : String(e);`);
        script.push(`      let shouldRetry = RETRYABLE_NAVIGATION_ERRORS.some(pattern => message.includes(pattern));`);
        script.push(`      if (_attempt === MAX_NAVIGATION_RETRIES - 1 || !shouldRetry) throw e;`);
        script.push(`      try {`);
        script.push(`        await page.close();`);
        script.push(`      } catch (closeError) {`);
        script.push(`        let closeMessage = closeError instanceof Error ? closeError.message : String(closeError);`);
        script.push(`        if (!closeMessage.includes('Target closed')) throw closeError;`);
        script.push(`      }`);
        script.push(`      page = await browser.newPage();`);
        script.push(`      trackRequests(page);`);
        script.push(`      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT);`);
        script.push(`      await page.setViewport(${js(viewport)});`);
        script.push(`      await new Promise(r => setTimeout(r, retryDelay(_attempt)));`);
        script.push(`    }`);
        script.push(`  }`);
        break;
      case 'wait':
        script.push(`  await page.waitForSelector(${js(params[0])});`);
        break;
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  script.push(
`
  for (let _attempt = 0; _attempt < 3; _attempt++) {
    try {
      await page.evaluate(async () => {
        for (let img of document.querySelectorAll('img')) {
          if (!img.complete) {
            await new Promise((resolve, reject) => {
              img.onload = resolve;
              img.onerror = () => reject(\`failed to load \${img.src}\`);
            });
          } else if(img.naturalHeight === 0) {
            return Promise.reject(\`failed to load \${img.src}\`);
          }
        }
      });
      break;
    } catch (e) {
      let shouldRetry =
        String(e).includes('Cannot find context with specified id') ||
        String(e).includes('Execution context was destroyed');

      if (_attempt === 2 || !shouldRetry) {
        throw e;
      }

      await new Promise(r => setTimeout(r, 500));
    }
  }
  await page.waitForFunction(() => document.documentElement.clientWidth > 0);

  for (let _attempt = 0; _attempt < 3; _attempt++) {
    try {
      await page.screenshot(${js(options)});
      break;
    } catch (e) {
      let shouldRetry =
        String(e).includes('Cannot take screenshot with 0 width') ||
        String(e).includes('Cannot find context with specified id') ||
        String(e).includes('Execution context was destroyed');

      if (_attempt === 2 || !shouldRetry) {
        throw e;
      }

      await new Promise(r => setTimeout(r, 500));
    }
  }
  await browser.close();
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
`
  );

  return script.join('\n');
}

export default async function screenshot(node: Code, options: Options, vfile: VFile, servers: Option<Servers>): Promise<Image> {
  let args = parseArgs<Args>(node, [
    required('filename', String),
    required('alt', String),
    required('width', Number),
    optional('height', Number, 0),
    optional('x', Number, 0),
    optional('y', Number, 0),
    optional('retina', ToBool, false)
  ]);

  assert(!!vfile.dirname, 'unknown dirname');
  assert(!!vfile.basename, 'unknown basename');
  assert(extname(args.filename) === '.png', `filename must have .png extnsion (${args.filename})`);
  assert(args.width > 0, `width must be positive`);
  assert(args.height !== 0 || (args.x === 0 && args.y === 0), `cannot specify x and y for fullscreen screenshots (height=0)`);

  let dirs = [...vfile.dirname!.split(sep), basename(vfile.basename!, '.md')];
  let dir = join(options.assets, 'images', ...dirs);

  let { filename } = args;

  if (args.retina) {
    filename = `${basename(filename, '.png')}@2x.png`;
  }

  await mkdirp(dir, {});
  
  let path = join(dir, filename) as `${string}.png`;
  let script = compile(node.value, path, args);

  console.log(`\nGenerating screenshot: ${path}\n`)
  console.log(`$ node -\n${script.trimRight()}`);

  for (let restarts = 0; ; restarts++) {
    try {
      await runScript(script);
      break;
    } catch (e) {
      if (!isServerHung(e) || !servers || restarts === MAX_SERVER_RESTARTS) {
        throw e;
      }

      await restartServers(servers, e);
    }
  }

  let src = `/images/${dirs.join('/')}/${filename}`;
  let { alt } = args;
  let { position, data } = node;

  console.log(`\nScreenshot generated: ${src}\n`);
  return {
    type: 'image',
    url: src,
    alt,
    position,
    data
  };
}
