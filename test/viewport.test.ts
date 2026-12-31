import assert from 'node:assert/strict';
import { test } from 'node:test';
import { followKeyboard } from '../src/web/viewport';

/** What an iPhone (iOS 27, from the home screen) was seen to report. */
test('the app is as high as what is above the keyboard, and only while there may be one', async () => {
  const was = { document: globalThis.document, window: globalThis.window };
  let height = '';
  let low = false;
  const on: Record<string, () => void> = {};
  const doc: any = {
    activeElement: { tagName: 'BODY' },
    documentElement: { classList: { toggle: (_: string, v: boolean) => (low = v) }, style: { setProperty: (_: string, v: string) => (height = v), removeProperty: () => (height = '') } },
    addEventListener: (k: string, f: () => void) => (on[k] = f),
  };
  Object.assign(globalThis, { document: doc, window: { scrollTo() {} } });
  try {
    const vv: any = { height: 812, offsetTop: 0, addEventListener: (k: string, f: () => void) => (on[k] = f) };
    const reports = (h: number) => ((vv.height = h), on.resize());
    followKeyboard(vv);
    assert.equal(height, '', 'left to the style sheet');
    doc.activeElement = { tagName: 'TEXTAREA' };
    reports(415);
    assert.equal(height, '415px');
    assert.equal(low, false);
    // typing on its side: hardly anything is left, the bars give way
    reports(110);
    assert.equal(low, true);

    // turned on its side the box is made anew and the keyboard goes; its height is still taken off
    doc.activeElement = { tagName: 'BODY' };
    reports(334);
    assert.equal(height, '');
    assert.equal(low, false);
    reports(110);
    assert.equal(low, false, 'the keyboard is gone, whatever is reported');
    reports(272);
    assert.equal(height, '', 'back upright');

    // the keyboard goes without a word: once the focus is gone for good
    doc.activeElement = { tagName: 'INPUT' };
    reports(415);
    doc.activeElement = { tagName: 'BODY' };
    on.focusout();
    assert.equal(height, '415px', 'nothing moves under the finger');
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(height, '');

    // the height it still has from before is what it is with the keyboard: no change is reported
    doc.activeElement = { tagName: 'TEXTAREA' };
    on.focusin();
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(height, '415px');

    doc.activeElement = { tagName: 'DIV', isContentEditable: true };
    reports(400);
    assert.equal(height, '400px');
  } finally {
    Object.assign(globalThis, was);
  }
});
