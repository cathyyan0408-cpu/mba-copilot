#!/usr/bin/env node
// `npm run canvas:sync` — copy a Canvas course's files into your copilot.
//
//   npm run canvas:sync                                  list your courses
//   npm run canvas:sync -- --course "name"               preview: nothing is uploaded
//   npm run canvas:sync -- --course "name" --upload      upload new and changed files
//   … --upload --limit 2                                 upload at most 2 (for a test)
//
// It signs in to your own site and uploads the way the browser does. Run
// `npm run canvas:key` first. Prints names and results only, never a key.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { embedOrDiscard } from '../lib/uploads.ts';
import { canvasList, courseFiles, httpsOrigin, matchCourses, planSync, signIn } from './canvas-lib.mjs';

const SMALL_FILE = 4 * 1024 * 1024;
const PART_SIZE = 3.5 * 1024 * 1024;
const BATCH = 25;

const { values: options } = parseArgs({
  options: {
    course: { type: 'string' },
    upload: { type: 'boolean', default: false },
    limit: { type: 'string' },
  },
});

const read = (name) => {
  const path = fileURLToPath(new URL(`../${name}`, import.meta.url));
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
};

/** The JSON of a response from the copilot, or an error with its own message. */
async function json(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || data.error || `your site answered ${response.status}`);
  return data;
}

/** Try a step up to three times, pausing longer each time. */
async function retry(step) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

const postJson = (request, path, body) =>
  request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Download one file from Canvas and add it to the copilot at `path`. */
async function uploadFile(request, { file, path, replaceIds }) {
  // Canvas download links carry their own permission, so the token isn't sent.
  const download = await retry(async () => {
    const response = await fetch(file.url, { signal: AbortSignal.timeout(300000) });
    if (!response.ok) throw new Error(`Canvas download answered ${response.status}`);
    return response.blob();
  });
  const name = path.slice(path.lastIndexOf('/') + 1);

  let extracted;
  if (download.size <= SMALL_FILE) {
    const form = new FormData();
    form.append('file', download, name);
    form.append('filename', path);
    form.append('replace_ids', JSON.stringify(replaceIds));
    extracted = await json(await request('/api/backend/extract', { method: 'POST', body: form }));
  } else {
    const parts = [];
    for (let start = 0, partNumber = 1; start < download.size; start += PART_SIZE, partNumber += 1) {
      const part = await retry(async () => {
        const form = new FormData();
        form.append('chunk', download.slice(start, start + PART_SIZE), 'part');
        form.append('partNumber', String(partNumber));
        return json(await request('/api/upload-chunk?action=part', { method: 'POST', body: form }));
      });
      parts.push({ url: part.url, partNumber: part.partNumber });
    }
    extracted = await json(
      await postJson(request, '/api/upload-chunk?action=extract', { parts, filename: path, replace_ids: replaceIds }),
    );
  }

  const { document_id, filename, uploaded_at, total_chunks, chunks } = extracted;
  await embedOrDiscard(
    async () => {
      for (let i = 0; i < chunks.length; i += BATCH) {
        const body = { document_id, filename, uploaded_at, total_chunks, chunks: chunks.slice(i, i + BATCH) };
        await retry(async () => json(await postJson(request, '/api/backend/embed-batch', body)));
      }
    },
    () => request(`/api/backend/documents/${encodeURIComponent(document_id)}`, { method: 'DELETE' }),
  );
  return total_chunks;
}

async function main() {
  const settings = read('.env.canvas');
  const origin = httpsOrigin(settings.CANVAS_URL);
  const site = httpsOrigin(settings.COPILOT_URL);
  if (!origin || !site || !settings.CANVAS_TOKEN) {
    throw new Error('Canvas isn’t connected yet. Run "npm run canvas:key" first.');
  }
  const canvas = { origin, token: settings.CANVAS_TOKEN };
  const courses = await canvasList(canvas, '/api/v1/courses?enrollment_state=active');

  const matches = options.course ? matchCourses(courses, options.course) : [];
  if (matches.length !== 1) {
    if (options.course) console.log(`${matches.length} courses match "${options.course}".`);
    console.log('Your current courses:');
    for (const course of courses) if (course.name) console.log(`  - ${course.name}`);
    process.exitCode = options.course ? 1 : 0;
    return;
  }
  const course = matches[0];

  const request = await signIn(site, read('.env').AUTH_PASSWORD ?? '');
  const { documents = [] } = await json(await request('/api/backend/documents'));
  const { source, files } = await courseFiles(canvas, course.id);
  const plan = planSync(course.name, files, documents);

  console.log(`Course: ${course.name}`);
  console.log(`Found ${files.length} files in ${source === 'files' ? 'Files' : 'Modules (the Files area is hidden)'}.`);
  console.log(`\nTo upload (${plan.upload.length}):`);
  for (const item of plan.upload) {
    const size = (item.file.size / 1024 / 1024).toFixed(1);
    console.log(`  + ${item.path} (${size} MB${item.replaceIds.length ? ', replaces the older copy' : ''})`);
  }
  console.log(`\nAlready in your copilot: ${plan.current.length}`);
  console.log(`Skipped: ${plan.skipped.length}`);
  for (const item of plan.skipped) console.log(`  - ${item.name}: ${item.reason}`);

  if (!options.upload) {
    console.log('\nPreview only: nothing was uploaded.');
    return;
  }
  const limit = options.limit === undefined ? plan.upload.length : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 0) throw new Error('--limit needs a whole number.');
  const chosen = plan.upload.slice(0, limit);
  let failed = 0;
  console.log(`\nUploading ${chosen.length}…`);
  for (const item of chosen) {
    try {
      const passages = await uploadFile(request, item);
      console.log(`  ✓ ${item.path} (${passages} passages)`);
    } catch (error) {
      failed += 1;
      console.log(`  ✗ ${item.path}: ${error.message}`);
    }
  }
  console.log(`\nDone: ${chosen.length - failed} uploaded, ${failed} failed. Reload your copilot to see them.`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
});
