import assert from 'node:assert/strict';
import { test } from 'node:test';
import { httpsOrigin, matchCourses, nextPage, planSync } from './canvas-lib.mjs';

const file = (over) => ({
  id: 1,
  display_name: 'a.pdf',
  folders: [],
  url: 'https://canvas.example/files/1',
  size: 10,
  updated_at: '2026-09-01T00:00:00Z',
  ...over,
});

test('only https addresses are accepted', () => {
  assert.equal(httpsOrigin('https://canvas.example/courses/1'), 'https://canvas.example');
  assert.equal(httpsOrigin('http://canvas.example'), null);
  assert.equal(httpsOrigin('https://user:pw@canvas.example'), null);
  assert.equal(httpsOrigin(undefined), null);
});

test('the next page is followed only on the same address', () => {
  const link = (url) => `<${url}>; rel="next"`;
  const origin = 'https://canvas.example';
  assert.equal(nextPage(link(`${origin}/api?page=2`), origin), `${origin}/api?page=2`);
  assert.equal(nextPage(link('https://other.example/api?page=2'), origin), null);
  assert.equal(nextPage(null, origin), null);
});

test('courses match by part of their name', () => {
  const courses = [{ name: 'Generative AI for Business' }, { name: 'Finance' }, {}];
  assert.deepEqual(matchCourses(courses, 'generative ai'), [courses[0]]);
});

test('new files are uploaded under the course folder, unreadable ones skipped', () => {
  const plan = planSync(
    'AI / Business',
    [file({ folders: ['Week 1'] }), file({ id: 2, display_name: 'b.mp4' }), file({ id: 3, display_name: 'c.pdf', locked_for_user: true })],
    [],
  );
  assert.deepEqual(plan.upload.map((u) => u.path), ['AI - Business/Week 1/a.pdf']);
  assert.equal(plan.skipped.length, 2);
});

test('an up-to-date copy is left alone and an older one replaced', () => {
  const doc = (uploaded_at) => [{ id: 'd', filename: 'C/a.pdf', uploaded_at }];
  assert.deepEqual(planSync('C', [file()], doc('2026-10-01T00:00:00')).current, ['C/a.pdf']);
  assert.deepEqual(planSync('C', [file()], doc('2026-08-01T00:00:00')).upload[0].replaceIds, ['d']);
});

test('two files with the same name keep separate paths', () => {
  const plan = planSync('C', [file(), file({ id: 2 })], []);
  assert.deepEqual(plan.upload.map((u) => u.path), ['C/a.pdf', 'C/a (2).pdf']);
});
