import { app, ipcMain } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getSetting } from './settings.js';

/**
 * Fallback for the inline video player: when the page arms a capture and the
 * Google Messages download ends up as a real browser download (rather than a
 * blob link the page script can intercept), save it to a temp file instead of
 * prompting, then hand the bytes back to the page.
 */

const CAPTURE_WINDOW_MS = 20000;
const MAX_CAPTURE_BYTES = 512 * 1024 * 1024;

/** webContents id -> { name, expires } */
const armed = new Map();

function takeArmed(webContents) {
  if (!webContents) return null;
  const entry = armed.get(webContents.id);
  if (!entry) return null;
  armed.delete(webContents.id);
  return entry.expires >= Date.now() ? entry : null;
}

export function registerVideoHandlers() {
  ipcMain.on('video:capture-arm', (event, name) => {
    armed.set(event.sender.id, {
      name: String(name || ''),
      expires: Date.now() + CAPTURE_WINDOW_MS,
    });
  });

  ipcMain.on('video:capture-disarm', (event) => {
    armed.delete(event.sender.id);
  });

  ipcMain.handle('video:enabled', () => getSetting('inlineVideoPlayer') !== false);
}

export function configureVideoCapture(ses) {
  ses.on('will-download', (_event, item, webContents) => {
    const entry = takeArmed(webContents);
    if (!entry) return;

    const total = item.getTotalBytes();
    if (total > MAX_CAPTURE_BYTES) {
      webContents.send('video:capture-failed', 'too-large');
      return; // let the normal download continue
    }

    const tempPath = path.join(
      app.getPath('temp'),
      `gmessages-video-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    item.setSavePath(tempPath);
    webContents.send('video:capture-started');

    item.once('done', async (_doneEvent, state) => {
      try {
        if (state !== 'completed') {
          if (!webContents.isDestroyed()) webContents.send('video:capture-failed', state);
          return;
        }
        const data = await fs.readFile(tempPath);
        if (!webContents.isDestroyed()) {
          webContents.send('video:capture-data', {
            data,
            mimeType: item.getMimeType(),
            filename: item.getFilename(),
          });
        }
      } catch (err) {
        if (!webContents.isDestroyed()) webContents.send('video:capture-failed', String(err));
      } finally {
        fs.rm(tempPath, { force: true }).catch(() => {});
      }
    });
  });
}
