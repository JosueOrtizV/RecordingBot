#!/usr/bin/env node
/**
 * Helper interactivo para exportar la sesión de Google Meet del bot sin guardar
 * contraseñas ni cookies en el repositorio.
 *
 * Uso:
 *   node scripts/export-bot-session.mjs [ruta-salida.json]
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function loadPlaywright() {
  const candidates = [
    path.resolve(scriptDir, '../meeting-bot/node_modules/playwright'),
    path.resolve(process.cwd(), 'meeting-bot/node_modules/playwright'),
    path.resolve(process.cwd(), 'node_modules/playwright'),
    'playwright',
  ];

  for (const modPath of candidates) {
    try {
      return require(modPath);
    } catch {
      // Try next location
    }
  }

  console.error(
    'No se encontró el paquete "playwright". Ejecuta primero `npm --prefix meeting-bot ci` o instala Playwright.'
  );
  process.exit(1);
}

async function launchSystemOrBundledBrowser(chromium) {
  const launchOpts = {
    headless: false,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  };

  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({
        ...launchOpts,
        ...(channel ? { channel } : {}),
      });
    } catch {
      // Try next browser channel
    }
  }
  throw new Error('No se pudo abrir Chrome/Edge/Chromium en este equipo.');
}

async function main() {
  const outputFile = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : path.resolve(scriptDir, '..', 'bot-session.json');
  const { chromium } = loadPlaywright();

  console.log('\n=== Exportador de Sesión Google Meet para RecordingBot ===');
  console.log('1. Se abrirá una ventana limpia del navegador en Google Meet.');
  console.log('2. Inicia sesión con la cuenta dedicada del Notetaker.');
  console.log('3. Cuando veas la pantalla principal de Google Meet (con tu avatar arriba a la derecha),');
  console.log('   vuelve a esta terminal y presiona ENTER para exportar la sesión.\n');

  const browser = await launchSystemOrBundledBrowser(chromium);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  await page.goto('https://accounts.google.com/ServiceLogin?continue=https://meet.google.com/?hl=es-MX', {
    waitUntil: 'domcontentloaded',
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((resolve) => {
    rl.question('Presiona ENTER aquí cuando ya hayas iniciado sesión en Google Meet... ', () => {
      rl.close();
      resolve();
    });
  });

  // Ensure meet.google.com cookies are also hydrated
  if (!page.url().includes('meet.google.com')) {
    await page.goto('https://meet.google.com/?hl=es-MX', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(2500);
  }

  const state = await context.storageState();
  const googleCookies = (state.cookies || []).filter((c) =>
    (c.domain || '').toLowerCase().includes('google.com')
  );

  if (googleCookies.length === 0) {
    console.error('\n❌ No se detectaron cookies de Google. Asegúrate de haber completado el login.');
    await browser.close();
    process.exit(1);
  }

  fs.writeFileSync(outputFile, JSON.stringify(state, null, 2), 'utf8');
  await browser.close();

  console.log(`\n✅ Sesión exportada correctamente en: ${outputFile}`);
  console.log('Ahora ve al Panel Web -> Gestión de Usuarios (Admin) -> Conectar Cuenta Google');
  console.log('y sube o pega el contenido de ese archivo. Después puedes borrar el archivo local.\n');
}

main().catch((err) => {
  console.error('Error:', err?.message || err);
  process.exit(1);
});
