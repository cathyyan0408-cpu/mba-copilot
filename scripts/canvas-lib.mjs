// Helpers shared by `npm run canvas:key` and `npm run canvas:sync`: the private
// settings file, talking to Canvas, and deciding which files to upload.
import { cleanPath } from '../lib/tree-moves.ts';
import { replaceIdsFor } from '../lib/uploads.ts';

/** The file types the copilot can read (the same list as the upload box). */
export const SUPPORTED_EXTENSIONS = ['.pdf', '.docx', '.pptx', '.txt', '.md', '.csv'];

/** Larger than this is skipped: course documents are rarely this big. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/**
 * The origin of an https address, or null. The token and the site password are
 * only ever sent to an origin that passed this.
 */
export function httpsOrigin(text) {
  try {
    const url = new URL(String(text).trim());
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

/** The `rel="next"` address in a Canvas `Link` header, only if it stays on `origin`. */
export function nextPage(linkHeader, origin) {
  const match = /<([^>]+)>\s*;\s*rel="next"/.exec(linkHeader ?? '');
  if (!match) return null;
  return httpsOrigin(match[1]) === origin ? match[1] : null;
}

/** One Canvas request. The token goes to the Canvas origin only. */
async function canvasFetch({ origin, token }, url) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Canvas answered ${response.status}`), { status: response.status });
  }
  return { data: await response.json(), next: nextPage(response.headers.get('link'), origin) };
}

/** A single Canvas object, e.g. `/api/v1/users/self`. */
export async function canvasGet(canvas, path) {
  return (await canvasFetch(canvas, canvas.origin + path)).data;
}

/** Every item of a paginated Canvas list. */
export async function canvasList(canvas, path) {
  const items = [];
  let url = `${canvas.origin}${path}${path.includes('?') ? '&' : '?'}per_page=100`;
  while (url) {
    const page = await canvasFetch(canvas, url);
    items.push(...page.data);
    url = page.next;
  }
  return items;
}

/** The courses whose name contains `query`, ignoring case. */
export function matchCourses(courses, query) {
  const wanted = query.trim().toLowerCase();
  return courses.filter((course) => course.name?.toLowerCase().includes(wanted));
}

/** One folder or file name that is safe as a segment of a document path. */
const segment = (name) => String(name).replace(/[/\\]/g, '-').trim();

/**
 * A course's files, each with the folders it sits in. Reads the Files area; when
 * a course hides it, reads the files linked from Modules instead.
 *
 * @returns {Promise<{ source: 'files' | 'modules', files: object[] }>}
 */
export async function courseFiles(canvas, courseId) {
  const base = `/api/v1/courses/${courseId}`;
  try {
    const files = await canvasList(canvas, `${base}/files`);
    const folders = await canvasList(canvas, `${base}/folders`).catch(() => []);
    const names = new Map(folders.map((f) => [f.id, f.full_name.split('/').slice(1)]));
    return { source: 'files', files: files.map((f) => ({ ...f, folders: names.get(f.folder_id) ?? [] })) };
  } catch (error) {
    if (![401, 403, 404].includes(error.status)) throw error;
  }
  const modules = await canvasList(canvas, `${base}/modules`);
  const files = [];
  const seen = new Set();
  for (const courseModule of modules) {
    for (const item of await canvasList(canvas, `${base}/modules/${courseModule.id}/items`)) {
      if (item.type !== 'File' || seen.has(item.content_id)) continue;
      seen.add(item.content_id);
      try {
        const file = await canvasGet(canvas, `${base}/files/${item.content_id}`);
        files.push({ ...file, folders: [courseModule.name] });
      } catch (error) {
        if (![401, 403, 404].includes(error.status)) throw error;
        files.push({ id: item.content_id, display_name: item.title, folders: [courseModule.name], locked_for_user: true });
      }
    }
  }
  return { source: 'modules', files };
}

/** A time from Canvas or the copilot in milliseconds; a time without a zone is UTC. */
export function timeOf(text) {
  if (!text) return 0;
  const zoned = /(Z|[+-]\d\d:?\d\d)$/i.test(text) ? text : `${text}Z`;
  return Date.parse(zoned) || 0;
}

/**
 * Decide what to do with each course file.
 *
 * @param {string} courseName - becomes the top folder in the copilot
 * @param {object[]} files - from `courseFiles`
 * @param {{ id: string, filename: string, uploaded_at?: string }[]} documents - already in the copilot
 * @returns {{ upload: { file: object, path: string, replaceIds: string[] }[],
 *   current: string[], skipped: { name: string, reason: string }[] }}
 */
export function planSync(courseName, files, documents) {
  const plan = { upload: [], current: [], skipped: [] };
  const taken = new Set();
  for (const file of files) {
    const name = segment(file.display_name ?? file.filename ?? `file ${file.id}`);
    const skip = (reason) => plan.skipped.push({ name, reason });
    const extension = SUPPORTED_EXTENSIONS.find((ext) => name.toLowerCase().endsWith(ext));
    if (!extension) {
      skip('a type the copilot can’t read');
      continue;
    }
    if (file.locked_for_user || !file.url) {
      skip('locked or not downloadable for you');
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      skip('over 100 MB');
      continue;
    }
    const folders = [courseName, ...file.folders].map(segment).filter(Boolean);
    let path = cleanPath([...folders, name].join('/'));
    if (path && taken.has(path)) {
      const stem = name.slice(0, -extension.length);
      path = cleanPath([...folders, `${stem} (${file.id})${name.slice(-extension.length)}`].join('/'));
    }
    if (!path) {
      skip('its name or folder can’t be used');
      continue;
    }
    taken.add(path);
    const replaceIds = replaceIdsFor(documents, path);
    const copies = documents.filter((doc) => replaceIds.includes(doc.id));
    if (copies.length > 0 && copies.every((doc) => timeOf(doc.uploaded_at) >= timeOf(file.updated_at))) {
      plan.current.push(path);
    } else {
      plan.upload.push({ file, path, replaceIds });
    }
  }
  return plan;
}

/**
 * Sign in to the student's own copilot the way the sign-in page does, and return
 * a `fetch` for it that carries the session.
 */
export async function signIn(site, password) {
  const jar = new Map();
  const request = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(site + path, {
      redirect: 'manual',
      signal: AbortSignal.timeout(300000),
      ...init,
      headers,
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const at = pair.indexOf('=');
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };

  const csrf = await request('/api/auth/csrf');
  if (!csrf.ok) throw new Error(`Your site answered ${csrf.status}. Check its address.`);
  const { csrfToken } = await csrf.json();
  await request('/api/auth/callback/credentials', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrfToken, password }),
  });
  const session = await request('/api/auth/session');
  if (!session.ok || !(await session.json())?.user) {
    throw new Error('Your site refused the password saved on this computer. Run "npm run keys", then redeploy.');
  }
  return request;
}
