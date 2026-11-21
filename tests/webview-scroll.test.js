'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const { patchTranscriptFollow } = require('../src/webview-scroll');

const legacy = 'function follow(ref,smooth=!1){let node=ref.current;if(!node)return;if(smooth)node.scrollTo({top:node.scrollHeight,behavior:"smooth"});else node.scrollTop=node.scrollHeight}';
const current = 'function lN(e,t=!1){let n=e.current;if(!n)return;if(t)ose(n,n.scrollHeight);else n.scrollTop=n.scrollHeight}';

for (const source of [legacy, current]) {
  const [patched, status] = patchTranscriptFollow(source);
  assert.equal(status, 'Transcript scroll intent: patched');
  assert.deepEqual(patchTranscriptFollow(patched), [patched, 'Transcript scroll intent: already patched']);

  const calls = [];
  const node = { scrollHeight: 120, scrollTop: 4, scrollTo(options) { calls.push(['scrollTo', options.top, options.behavior]); } };
  const context = { ose(target, height) { assert.equal(target, node); calls.push(['delegate', height]); } };
  const follow = vm.runInNewContext('(' + patched + ')', context);
  follow({ current: node });
  assert.equal(node.scrollTop, 120);

  node.scrollTop = 4;
  context.__INCIPIT_ALLOW_TRANSCRIPT_FOLLOW__ = (target, explicit) => {
    assert.equal(target, node);
    calls.push(['intent', explicit]);
    return explicit;
  };
  follow({ current: null });
  follow({ current: node });
  assert.equal(node.scrollTop, 4);
  follow({ current: node }, true);
  assert.deepEqual(calls, [
    ['intent', false], ['intent', true],
    source === current ? ['delegate', 120] : ['scrollTo', 120, 'smooth'],
  ]);
}

for (const source of [legacy + current, current + current, current.replace('ose(n,n.scrollHeight)', 'ose(n,n.clientHeight)')]) {
  const [result, status] = patchTranscriptFollow(source);
  assert.equal(result, source);
  assert.match(status, /degraded/);
}

console.log('Transcript follow compatibility tests passed.');
