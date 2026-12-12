// Core installer for `incipit`.
//
// This module locates the local Claude Code extension, patches
// `extension.js` and `webview/index.js`, syncs webview assets, installs
// system fonts, and writes webview-side theme assets. The regex anchors
// target the minified bundle shape and may need to move when the extension
// updates.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const vm = require('vm');

const { atomicWrite } = require('./fs-atomic');
const { parseHostExpression, visitSyntax, propertyName } = require('./host-source');
const { privateMessageListeners } = require('./host-message-guard');
const { patchTranscriptFollow } = require('./webview-scroll');
const { patchTaskEvents, taskEventPreamble } = require('./webview-task-events');
const { patchAgentMessages } = require('./webview-agent-messages');
const { HOST_BADGE_COMM_ATTACH } = require('./badge-iife');
const {
  buildInstallManifestPreamble,
  patchContract,
} = require('./patch-contract');
const { CUSTOM_ICON_NAMES, SVG_ICON_NAMES, PNG_ICON_NAME } = require('./custom-icon');

// ============================================================
// constants
// ============================================================

const {
  getFeatures,
  getTheme,
  getLanguage,
  PALETTE_OPTIONS,
  pruneRetiredConfigKeys,
} = require('./config');
const {
  applyWorkbenchOverlayForTarget,
  preflightWorkbenchOverlayForTarget,
} = require('./workbench-overlay');

const CLAUDE_CODE_EXTENSION_PREFIX = 'anthropic.claude-code-';
const ENHANCE_TARGET_NAME = 'enhance.js';
const THEME_TARGET_NAME = 'theme.css';

// The companion extension (a real, separate VS Code extension providing
// CodeLens actions to reference a selection/file in Claude Code) ships
// source under `companion/claude-selection-reference/`. It is installed
// into the same extensions directory as the Claude Code target itself.
const COMPANION_EXTENSION_SOURCE_DIR = path.join('companion', 'claude-selection-reference');
const COMPANION_EXTENSION_PREFIX = 'incipit.claude-selection-reference-';

// Root-level webview files as `[sourceRelativePath, targetFileName]`.
// `theme.css` stays separate from the JS template string so CSS comments and
// backticks cannot terminate the template by accident.
const ROOT_WEBVIEW_FILES = [
  [path.join('data', 'claude_code_enhance.js'), ENHANCE_TARGET_NAME],
  [path.join('data', 'enhance_shared.js'),      'enhance_shared.js'],
  [path.join('data', 'runtime_kernel.js'),      'runtime_kernel.js'],
  [path.join('data', 'execution_lifecycle.js'), 'execution_lifecycle.js'],
  [path.join('data', 'capability.js'),          'capability.js'],
  [path.join('data', 'enhance_footer_badge.js'), 'enhance_footer_badge.js'],
  [path.join('data', 'cache-window.js'),         'cache-window.js'],
  [path.join('data', 'agent-map.js'),            'agent-map.js'],
  [path.join('data', 'enhance_thinking.js'),    'enhance_thinking.js'],
  [path.join('data', 'enhance_typography.js'),  'enhance_typography.js'],
  [path.join('data', 'syntax_highlight.js'),     'syntax_highlight.js'],
  [path.join('data', 'file_reference.js'),       'file_reference.js'],
  [path.join('data', 'mermaid_render.js'),      'mermaid_render.js'],
  [path.join('data', 'enhance_legacy.js'),      'enhance_legacy.js'],
  [path.join('data', 'host_probe.js'),           'host_probe.js'],
  [path.join('data', 'host-badge.cjs'),          'host-badge.cjs'],
  [path.join('data', 'editor-reference.cjs'),    'editor-reference.cjs'],
  [path.join('data', 'tool-diff-source.cjs'),    'tool-diff-source.cjs'],
  [path.join('data', 'change-review-source.cjs'), 'change-review-source.cjs'],
  [path.join('data', 'tool_cards.js'),           'tool_cards.js'],
  [path.join('data', 'tool_headline.js'),        'tool_headline.js'],
  [path.join('data', 'agent_activity.js'),       'agent_activity.js'],
  [path.join('data', 'agent_activity_state.js'), 'agent_activity_state.js'],
  [path.join('data', 'agent_activity_source.js'), 'agent_activity_source.js'],
  [path.join('data', 'agent_activity_dom.js'),   'agent_activity_dom.js'],
  [path.join('data', 'agent_history_view.js'),   'agent_history_view.js'],
  [path.join('data', 'agent_rich_text.js'),      'agent_rich_text.js'],
  [path.join('data', 'render_queue.js'),         'render_queue.js'],
  [path.join('data', 'tool_row_preview.js'),     'tool_row_preview.js'],
  [path.join('data', 'workflow_activity.js'),    'workflow_activity.js'],
  [path.join('data', 'agent-activity-source.cjs'), 'agent-activity-source.cjs'],
  [path.join('data', 'agent-journal.cjs'),        'agent-journal.cjs'],
  [path.join('data', 'activity_groups.js'),      'activity_groups.js'],
  [path.join('data', 'transcript_layout.js'),    'transcript_layout.js'],
  [path.join('data', 'transcript_scroll.js'),    'transcript_scroll.js'],
  [path.join('data', 'markdown_preprocess.js'),  'markdown_preprocess.js'],
  [path.join('data', 'math_tokens.js'),         'math_tokens.js'],
  [path.join('data', 'math_rewriter.js'),       'math_rewriter.js'],
  [path.join('data', 'theme.css'),              THEME_TARGET_NAME],
  [path.join('data', 'conversation_outline.css'), 'conversation_outline.css'],
  [path.join('data', 'task_indicator.css'), 'task_indicator.css'],
  // Palette overrides are always copied so users can switch themes without
  // needing a package update just to make the selected stylesheet available.
  [path.join('data', 'warm-white-override.css'), 'warm-white-override.css'],
  [path.join('data', 'ink-black-override.css'),  'ink-black-override.css'],
];

const CDN_HOST = 'https://cdnjs.cloudflare.com';
const IMPORT_MARKER =
  'import("./enhance.js").catch(e=>console.error("[incipit] enhance.js import failed",e));';
// Local asset subtrees copied from `data/<name>/` to `webview/<name>/`.
// Sync the whole subtree so math, highlighting, fonts, and mermaid work offline.
const LOCAL_ASSET_TREES = ['katex', 'hljs', 'fonts', 'effort-brain', 'capability', 'legacy', 'mermaid', 'diff', 'markdown'];
const DORMANT_WEBVIEW_ASSET_FILES = Object.freeze({
  legacy: new Set(['session_status.js']),
});
// Asset subtrees we used to ship but no longer need. `apply` wipes these on
// sight so upgrades never leave dead bytes behind in the host webview folder.
const LEGACY_ASSET_TREES = ['mathjax'];

// Files copied into the user font directory. Only the Latin serif family is
// installed here. CJK faces are left to the system fallback stack.
const SYSTEM_FONT_FILES = [
  ['IBMPlexSerif-Regular.ttf',  'ibm-plex-serif', 'IBM Plex Serif Regular (TrueType)'],
  ['IBMPlexSerif-SemiBold.ttf', 'ibm-plex-serif', 'IBM Plex Serif SemiBold (TrueType)'],
];

const HOST_CONTACT_ROUTE_SCHEMA = 1;
const HOST_CONTACT_ROUTE_CATALOG = Object.freeze([
  {
    version: '2.1.121',
    extensionSha256: 'c980466139fdcd080ac152dc4ee7788ea952269a257d4a998128abe28537baa7',
    webviewSha256: '3d31890fdaf6652321c364a5487dcc06cf562f8a01075205c5f94adf8142598c',
  },
  {
    version: '2.1.138',
    extensionSha256: '2eb0e3330338ab8bf4e5da55a0735af8381d11f027475c96ab75f8145b24cd3e',
    webviewSha256: '355bc0126b0996b520cc59b1cadff20e6d28398130710822d5c9cfe88004da4e',
  },
  {
    version: '2.1.141',
    extensionSha256: '23f19a6044439e67c5f2532c3fd02bb63397ee7835040a51ba114474367abd1e',
    webviewSha256: 'd756d1d369cfb41ad0ec620506c7c7e11b2fbf4528516b62e0375a5e658e3b13',
  },
  {
    version: '2.1.142',
    extensionSha256: '3a56333fa3b4741d745ec73eee24bf265136e7515be5af6856c238d09553c5c7',
    webviewSha256: '2727800f6031127b5a19990ff06d0e808e059db3a34eb71d796c8c7e9b721594',
  },
  {
    version: '2.1.143',
    extensionSha256: '2872829b556b4a8cdf90aabaadaa7707414db77f898bb6a9334f007331b8a39f',
    webviewSha256: '99f00381e05d64f0556e00e72cb4d5407cbd0f27527024c99f73865b22bff5b9',
  },
  {
    version: '2.1.145',
    extensionSha256: '875f3cbefa2eae50ad6e4c33fafeee497157b90fa51c0ff8081ec067850f146d',
    webviewSha256: '4859359df2997722b41ed109cb0217b6b4bfa88646a1c4036f08f1ab130dc687',
  },
  {
    version: '2.1.154',
    extensionSha256: '82cf1477100459cf31f4d5d9e425789d0bee81c32c26cbfa471fceca7a177ae9',
    webviewSha256: '37193761cc06e9443be9bf99ae3ebd6aeaa7295ac07ae54159a9ce54477e2cd6',
  },
  {
    version: '2.1.160',
    extensionSha256: '01e8fbadf710055b2f678ad413c14ac04b7f41f342b67447d30228874e016f48',
    webviewSha256: 'c4321ebc89d056588de2d41efaf8fa169909d43875db30fe2aeb67bec245341c',
  },
  {
    version: '2.1.162',
    extensionSha256: 'cbc8350fd9d1dbc0c1ab07dfde6280b31006c346eef0c8242014d47c0d39188b',
    webviewSha256: '415f5be0981b6b5d2f5759e9daaf7690570e7eaa07e638167eb0a585ac5e70fb',
  },
  {
    version: '2.1.163',
    extensionSha256: '0a99ecad92c305ab7c8a482fd18c8cafc114d8fc3cebf3ef5400c6efe13f6d50',
    webviewSha256: 'c044efb557df9b7c173e9fabc0334facf117dc104a3ad94863ad28d0ff270911',
  },
  {
    version: '2.1.165',
    extensionSha256: 'a03358881f4740909af9deec24f7dd7a621c6c246683c902d999f0f0e882cbe5',
    webviewSha256: '4b08e0ca11197f6c7687ea6612a8f3af995b52c8a84fabf75295611c7d32f715',
  },
  {
    version: '2.1.167',
    extensionSha256: '0aedeb12d12459abecfbe9007125b657be46eb79c613edd1eb6034963d3cd48f',
    webviewSha256: '4f328fa980bc5e7b9a52f05525ab26d9439f8b3a04ca465e335aa3cb5bbffa2a',
  },
  {
    version: '2.1.168',
    extensionSha256: 'e73d08fdf2f35870a5db7370b9a86810931fe1b982c6dd64f7e5d590faab2dd7',
    webviewSha256: '57879b6a03a6d01a9ee165cebf3a34340c2854b7111ac439860de21179acacac',
  },
  {
    version: '2.1.170',
    extensionSha256: '106dd629f9c2456af8a26261f8a3ad7d68362d6fb54a521f8f03c6cfb9693615',
    webviewSha256: 'ed5906fb7658b52c60b4f3ea0856a09725511c2984e97fe7a74631101cd28824',
  },
  {
    version: '2.1.175',
    extensionSha256: '1b0b070875f936afb2f835f642c3cb102e06e4424327c8c5ca41301ef391e3c1',
    webviewSha256: 'dd6fb947a96e9015c7bddc9a0b2f6ffa946f31cec298778a588b169b73797bdb',
  },
  {
    version: '2.1.177',
    extensionSha256: '79da283cd8acc3862b93e5affccdeafe799b4ba0153cdb4ec55c8518e16e707c',
    webviewSha256: '8af7e7a5cedb7b2737c4c715b1c52b0aa129d9cc3a57a216ce1c8ce5ea779fc6',
  },
  {
    version: '2.1.179',
    extensionSha256: '243c7b4f6e9d5b6647bab9fa603cc8c2733da8dee0a375c3a746439836c921dd',
    webviewSha256: 'ef2a059cd0a454c1afc356d720458dd3e2fcef6fea35b6fd62c82ed9a04d2713',
  },
  {
    version: '2.1.185',
    extensionSha256: '4e1329e4ebd02f78c77b6b6013ddb92a072c55fadd1fe4af77529ed162834a91',
    webviewSha256: 'ef1aae5e2ebd85bf753d7d226da505d4133839241cd8d08d808e6cf55cd2d5ad',
  },
  {
    version: '2.1.195',
    extensionSha256: 'f7fe40b9bc31e41a63420dee4001c4f606de774b2891a1e98f9de186fc570a03',
    webviewSha256: '0ee735b5687cb5f0d3c16cd434f7a6084882c22ee09fe1b4decf753972c6f4b5',
  },
  {
    version: '2.1.196',
    extensionSha256: '5d7c8dbddcfe019e0d491d245a0991d61227a169cddffd24704cb2b0abf90a48',
    webviewSha256: '8f217271fbbfa3ba922ca8c41810568673f4fcd8fa0650d7e640d789cda58ffe',
  },
  {
    version: '2.1.197',
    extensionSha256: 'b4dc84acdd26d7b90b9a5d3a434e413c60af21aaadd04efcdaeb14c9666c82de',
    webviewSha256: 'a66b4e36773f4267165fd3f26419b525c9609a2943602856a0f548361ac4cece',
  },
  {
    version: '2.1.199',
    extensionSha256: '970e7f13d84f6e5dced5e3cee047d94b6ddf53801f69843b5b7f16e0f22b9cc5',
    webviewSha256: '9d975a629702568feda07daee13db9f9651b7d4ac810a01ac38175e63092810c',
  },
  {
    version: '2.1.210',
    extensionSha256: 'eca01ae641957f18c01c3c7fd4fd3ff9a59ec5310b220c4ecfd5ee3cf01b8c8e',
    webviewSha256: '9b1588f26246927a41cc121c5df59c24078a2ecf524159505b20ccd2abdfa9c8',
  },
  {
    version: '2.1.218',
    extensionSha256: '3aae3fae2428888c0cf875490c02926241ba3941a4ea178d6b1316d0dc525818',
    webviewSha256: '41a6bef5785078bf411932d8219d1f66d253ef6ada90422ae046d9ff699d71d7',
  },
  {
    version: '2.1.220',
    extensionSha256: 'fa21620fa84e43995c84faca86f6172937c274e20a16abbe38f4a66e1dc65285',
    webviewSha256: 'c06c44d5e45fc8484ca2d7408b321dcda947466c6e583ef8bbe6f5c5dec24286',
  },
  {
    version: '2.1.227',
    extensionSha256: '0146a5abc0f2de7125d77e479cd53eab917b947629e2ee05517e2093040cdee3',
    webviewSha256: '6257163c47fe06ba848ac246e64877ae6af9690c35fa54137c4dc7c5ff8d7ca0',
  },
  {
    version: '2.1.231',
    extensionSha256: '7951e104be33cfaf0d0cc98a1c2621000b29021a9b1e9fef511ffdda9281af67',
    webviewSha256: '98150befd672dffc371d3209f2184667c2ca0c049ab7fc54cbfb174836949844',
  },
  {
    version: '2.1.232',
    extensionSha256: 'd36b97cfe48a585986c7a626e05cc537159909213acb0ce74c34c78789c00672',
    webviewSha256: 'efadaaf81f71194cb46d2282a5690f6e4bba489c3418575be167f8926b4a3c44',
  },
  {
    version: '2.1.233',
    extensionSha256: '4cbaabbd387a03ca5cf43138f230fe4f16893e30bfa657c7953b5825d4a1de51',
    webviewSha256: 'd9c15ef4c5bf94ac8e54d8bfd58aae29ac48d0997b8e731197bb4a86c3894f4c',
  },
  {
    version: '2.1.234',
    extensionSha256: 'ba5ff4ebe5f6709f13062bcc56a32f787eac91940f82e61297ed1dfb234a2280',
    webviewSha256: 'b559f085792ac8b0b0e46926f804b5b6c4cf99e984f4b8e0d09ccc72bd343015',
  },
  {
    version: '2.1.235',
    extensionSha256: 'ef6edd5ffe64cf5d6313685c90bc2694b150c561b0aee8ee27a71e3140423cd8',
    webviewSha256: '76d4a29bb65cb5aa5792d519a9025cd9877c9d20c8a35a53394b1fed48956d97',
  },
  {
    version: '2.1.238',
    extensionSha256: '70799d3bf0d558d19b102d4869ca53463f724c5f431d0d9df940bf6fbfd26a94',
    webviewSha256: '6ba7df68ca165a0d694df51871c33869447cedce0157eb70d3f569d7b271bc0e',
  },
  {
    version: '2.1.239',
    extensionSha256: '685839cb5e5c5583f4d25bd9d577dc8122efd22005e6c8cbebd1ee7d8366086a',
    webviewSha256: '81f9172c72a16ee64ea1e47af55c770200dbbba26d726edf6d9657f74fcabbdc',
  },
  {
    version: '2.1.241',
    extensionSha256: 'dfad55e168977ad34d83183bab0bf73b799e18752e935df9c39608b5243b22b2',
    webviewSha256: '282b68c13d0caec6426798214dc7b1182b3d141b76de0b3a2042420d338d625e',
  },
  {
    version: '2.1.246',
    extensionSha256: '624eba9eacd3a44d40e4d7f9b061573a9e12e6ac5e479d55782e2c36e105d11a',
    webviewSha256: 'b4d80db0926cde6e11b17d744d954782c54ece6c658f59de19ce7070f9dc54da',
  },
  {
    version: '2.1.247',
    extensionSha256: '2874f2dddc0e43a0812aa8d30d299f598b727b28c15400adf88cd32fd4d3c35d',
    webviewSha256: '31b4fa25b8e799a0e6bc31d6544513152a8b960f69a843c3c7df91a399630559',
  },
  {
    version: '2.1.250',
    extensionSha256: '8dc9e924e755afd3f65fff266d50aef21afe5bf8ae25ead1c67d2fa6dc90db0d',
    webviewSha256: 'd00e7db099e2ba4f11cd4dae4dec6e433c5a3a632e9b8fb23c4b748957799c72',
  },
  {
    version: '2.1.251',
    extensionSha256: '3976184231e566251a8e9c5f5e940ce2d3abb1ecce9ee4ec6e7d1067f00f43ba',
    webviewSha256: 'a0751d183a681e8cc59696250bda26d7ae495fd82b8574a31e65bbfeb0b0d9ad',
  },
  {
    version: '2.1.258',
    extensionSha256: '8d0ec100338102e52f3fce91abfa8ddb91281b5922206e56f655869dfdbf4348',
    webviewSha256: '559c3a4f04c143e05c52893a95394c1d77b2cda760dad7dbb732ba2dd91bac70',
  },
  {
    version: '2.1.260',
    extensionSha256: 'aab302fc0cfaf490d4ca3c1755396459bd5704c4db5231a8b242bd0f8ad2ee25',
    webviewSha256: '5444ee19e2a8f2485951c3a46d0dbde4e3d52eecb8336e22b2de3c35ac63c7f0',
  },
  {
    version: '2.1.263',
    extensionSha256: '0eb46198cbb1ae18578de0f7b28ba8903ac0fd4a5d213eeb7c7973f11d9bffb7',
    webviewSha256: 'a03b67638da956c9b1c403c639e52ba339ccecaacb52cf28d7d8eabd38b31339',
  },
  {
    version: '2.1.269',
    extensionSha256: '16b13dc77131961e61725cac7926389f4ba56fd1c371d428ec935b9ec5fd5e9d',
    webviewSha256: '26770bd9305a06514017cf6d0766487b38782f3d672261fdb70094ca51d83057',
  },
  {
    version: '2.1.270',
    extensionSha256: '3fb0abbb980d4b27c35ea52be075f753a2893817a3375bc03a29a3f59cd158be',
    webviewSha256: 'ec85ff7f907e9791c5222dfdd9dfc3b8c3db758fb2e48ca55f917d8901d0aa1e',
  },
  {
    version: '2.1.272',
    extensionSha256: 'b7500d7a0eb971cacef16c669d0cefa9c00e6400844b5a8d5cf1001f78a0ea71',
    webviewSha256: 'c94f5af74c832afa3631443ca16336cae587155f08fff0e22c340133f448e618',
  },
  {
    version: '2.1.278',
    extensionSha256: '3f6e126db2dc28d21d1745ae75089d5041e7f594c0d31a1a9ebd4daeb968d60d',
    webviewSha256: '8f9ed42eab7b64602b042f23649225e28dea388c4cb2d9ca0443e5ca82d721f3',
  },
  {
    version: '2.1.280',
    extensionSha256: '3860db58e46870cf9464ca4b34d3ed915009ab914bf51a4a6899581aed74a8a9',
    webviewSha256: '19ba8b6d409ef1fb56f122d9308e09473ba97e516e7ce1e2a0b9d4074d6df625',
  },
  {
    version: '2.1.291',
    extensionSha256: 'b339d116ae4f5a6c9d0cfc9efefff7b15b522e71f2c236bf9883dd10c72c56de',
    webviewSha256: 'ff7d8268232646e1c7ccea887b4609cf8e67b694c9f61ba81c7ae94f04327fc3',
  },
  {
    version: '2.1.300',
    extensionSha256: 'f8c439c3e06fecf2132ffc6fb70d426b040d3850db0785ba61f38c5373c3ec6a',
    webviewSha256: 'b88e8c07e0dee268073f4c02af831b772b3ac7b7ab5d9a59aec1213172907611',
  },
  {
    version: '2.1.301',
    extensionSha256: '65d43f4637c6a519d2b9b6b06be3b1f40532a437303684da87f349b7d1e2cd61',
    webviewSha256: '6603f2115a3d7b8a5286b527cb9d5c30749c98b97c7147f3da771ac04319e610',
  },
  {
    version: '2.1.307',
    extensionSha256: 'a7b39f39b2824158a343b355d8f7f42b88dab41ed7bd8b329a93c331b0867995',
    webviewSha256: '0ceffb0fd2022e4cec27bc8175f5416fefa5fc838c533d2e6dad878510eb0b49',
  },
  {
    version: '2.1.323',
    extensionSha256: 'cdc6cc5caf6a677dffe798c3805266a9e0612d0fe722b240a87bc9ce5e20060e',
    webviewSha256: '2722206536d987d4b7e448b3b3b5b8acce3b6c493c1b4aa30a49def4d946db6a',
  },
  {
    version: '2.1.325',
    extensionSha256: '1f94855dd66098c4ef63cc54b20f14fc08483c7a766249cb16500a3f5bbff12f',
    webviewSha256: '5bf0e85aeded6204050df563ab0f3f76dde93405d37df606a599d0fbc0f17b6c',
  },
  {
    version: '2.1.330',
    extensionSha256: 'd7d997a0dfd6634830268bb34f6292466f9a0d5a62e4c6f4d3302c3854c59089',
    webviewSha256: 'da6a959ba0a253849744a262df61a05afe04959869f2b0cd3ccdf8ab9661e47f',
  },
  {
    version: '2.1.332',
    extensionSha256: '29af37a51d50eb222d35ee7dd1485aec2508d30eb1dcd71b30c8cf488d4481d9',
    webviewSha256: '1f9884c4943be26ff4c3ca16b6d46db6879df5d203111a8bf07fc64f51df9420',
  },
  {
    version: '2.1.333',
    extensionSha256: '5d21874425d9d79b5be4a0d7e9a2b995a231a8c9824a0e44ca5a9145e926ca3f',
    webviewSha256: 'f59138f9d7f04fb7e821db17c68896c895d04553af5c072f9a3d3a9148991bce',
  },
  {
    version: '2.1.337',
    extensionSha256: '08d220d4e9c1cd280ba43b96798dc4d133d636347078fa6e59efca97505ef514',
    webviewSha256: 'b7c8745c1a0786d64f7eeb9bf9ec433c12ed4ef31f7b9ec9d49810eb5d9bf6d2',
  },
  {
    version: '2.1.346',
    extensionSha256: '176342b58f4299b5ea68cbb7a657c559cc685f26330e1849861481a7296ea295',
    webviewSha256: 'c5f8c42f61045b4ccafc0c0ac216e8671de3a7f8d1694098db20f4c044a3a64e',
  },
]);

function sanitizeFontFamilyValue(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // Reject characters that can terminate or corrupt the generated CSS
  // variable block.
  if (/[;{}\r\n]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function normalizedPalette(theme) {
  const palette = theme && theme.palette;
  return PALETTE_OPTIONS.includes(palette) ? palette : 'warm-black';
}

// ============================================================
// regexes
// ============================================================

const VERSION_RE = /anthropic\.claude-code-(\d+(?:\.\d+)+)/;

const STATIC_IMPORT_RE = /(?:\r?\n)?import\s+['"]\.\/enhance\.js['"];?(?:\r?\n)?/;
const DYNAMIC_IMPORT_RE =
  /(?:\r?\n)?import\(\s*['"]\.\/enhance\.js['"]\s*\)(?:\.catch\([^)]*\))?;?(?:\r?\n)?/;

// Patch the final "markdown string -> file.value" handoff in the bundled
// `react-markdown` wrapper instead of relying on the exact compiled children
// initializer (`$.children || ""`), which is more volatile across builds.
const MARKDOWN_ASSIGN_PATTERN =
  /if\(typeof ([A-Za-z_$][\w$]*)==="string"\)([A-Za-z_$][\w$]*)\.value=\1;else ([A-Za-z_$][\w$]*)\("Unexpected value `"\+\1\+"` for `children` prop, expected `string`"\)/g;
const MARKDOWN_LEGACY_CHILDREN_RE =
  /([A-Za-z_$][\w$]*)=window\.__CLAUDE_ENHANCE_PREPROCESS_MARKDOWN__\?window\.__CLAUDE_ENHANCE_PREPROCESS_MARKDOWN__\(\$\.children\|\|""\):\(\$\.children\|\|""\)/g;
const MARKDOWN_ASSIGN_PATCHED_RE =
  /if\(typeof [A-Za-z_$][\w$]*==="string"\)\{if\(window\.__CLAUDE_ENHANCE_PREPROCESS_MARKDOWN__\)[A-Za-z_$][\w$]*=window\.__CLAUDE_ENHANCE_PREPROCESS_MARKDOWN__\([A-Za-z_$][\w$]*\);[A-Za-z_$][\w$]*\.value=[A-Za-z_$][\w$]*;\}else [A-Za-z_$][\w$]*\("Unexpected value `"\+[A-Za-z_$][\w$]*\+"` for `children` prop, expected `string`"\)/;
const MARKDOWN_CODE_COMPONENT_SIGNATURE_PATTERN =
  /code:\(\{children:([A-Za-z_$][\w$]*),className:([A-Za-z_$][\w$]*)\}\)=>\{/g;
const MARKDOWN_CODE_COMPONENT_V1_PATCHED_PATTERN =
  /code:\(\{children:([A-Za-z_$][\w$]*),className:([A-Za-z_$][\w$]*)\}\)=>\{if\(\2\)\{let ([A-Za-z_$][\w$]*)=String\(\1\),__incipitHtml=window\.__INCIPIT_HIGHLIGHT_CODE_HTML__&&window\.__INCIPIT_HIGHLIGHT_CODE_HTML__\(\3,\2\);if\(__incipitHtml!==null&&__incipitHtml!==void 0\)return ([A-Za-z_$][\w$]*)\.default\.createElement\("code",\{className:\2\+" hljs",dangerouslySetInnerHTML:\{__html:__incipitHtml\}\}\);return \4\.default\.createElement\("code",\{className:\2\},\1\)\}let \3=String\(\1\);/g;
const MARKDOWN_CODE_HIGHLIGHT_CALL =
  'window.__INCIPIT_HIGHLIGHT_CODE_HTML__&&window.__INCIPIT_HIGHLIGHT_CODE_HTML__(';
// The at-mention command setup exists in two upstream families, and both are
// still live in the wild:
//
//   emitter family   (<= 2.1.220): `function f(subscriptions, emitter, webviews)`
//     delivery is `emitter.fire(mention)` and visibility is
//     `webviews.hasVisibleWebview()`. The host had no retry, so the bridge has
//     to open the panel itself and fire twice to beat webview cold start.
//   delivery family  (>= 2.1.231): `function f(subscriptions, manager)`
//     the host now owns delivery through a local helper that walks
//     deliver -> revealAndDeliver -> stashForNextChatSurface -> openLast, and
//     `hasVisibleWebview` is gone in favour of per-surface `isChatSurface` /
//     `isVisible()`. Reuse that helper instead of re-inventing the timing hack.
//
// Anchor on the business signature (the command id plus the delivery method
// names), never on the surrounding neighbourhood — encoding adjacency is what
// broke this anchor on 2.1.231 (2026-08-13).
const AT_MENTION_COMMAND_ANCHOR_PATTERN =
  /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{([\s\S]{0,900}?)(\2\.push\(([A-Za-z_$][\w$]*)\.commands\.registerCommand\("claude-vscode\.insertAtMention")/g;
// 2.1.346 destructures the extension context and adds keyboard routing.
// Preserve the entire setup prefix and reuse the original delivery helper.
const AT_MENTION_DELIVERY_ANCHOR_PATTERN = new RegExp(
  String.raw`(function [\w$]+\((?:\{subscriptions:)?([\w$]+)(?:,globalState:[\w$]+\})?,([\w$]+)\)\{(?:let [^;{}]+;\2\.push\([\w$]+\);)?` +
  String.raw`async function ([\w$]+)\(([\w$]+)\)\{if\(\3\.deliverAtMention(s?)\(\5\)\)return;if\(\3\.revealAndDeliverAtMention\6\(\5\)\)return;\3\.stashAtMention\6ForNextChatSurface\(\5\)[^{}]{0,200}\}` +
  String.raw`(?:function [\w$]+\([^)]*\)\{[^{}]*\}async function [\w$]+\([^)]*\)\{[^{}]*await \4\([\w$]+\)\})?` +
  String.raw`(?:[\w$]+\(\2,\4\)[,;])?)(\2\.push\(([\w$]+)\.commands\.registerCommand\("claude-vscode\.insertAtMention")`,
  'g',
);
const AT_MENTION_COMMAND_PATCHED_RE =
  /commands\.registerCommand\("incipit\.claudeCode\.insertAtMention",async\(__incipitMention\)=>\{if\(typeof __incipitMention==="string"\)\{if\(![A-Za-z_$][\w$]*\.hasVisibleWebview\(\)\)await [A-Za-z_$][\w$]*\.commands\.executeCommand\("claude-vscode\.editor\.openLast"\);let __incipitFire=\(\)=>[A-Za-z_$][\w$]*\.fire\(__incipitMention\);setTimeout\(__incipitFire,80\);setTimeout\(__incipitFire,360\);return!0\}return!1\}\)/;
const CLAUDE_VISIBLE_COMMAND_PATCHED_RE =
  /commands\.registerCommand\("incipit\.claudeCode\.hasVisibleWebview",\(\)=>[A-Za-z_$][\w$]*\.hasVisibleWebview\(\)\)/;
const AT_MENTION_DELIVERY_PATCHED_RE =
  /commands\.registerCommand\("incipit\.claudeCode\.insertAtMention",async\(__incipitMention\)=>\{if\(typeof __incipitMention!=="string"\)return!1;await [A-Za-z_$][\w$]*\((?:__incipitMention|\[__incipitMention\])\);return!0\}\)/;
const CLAUDE_SURFACE_VISIBLE_PATCHED_RE =
  /commands\.registerCommand\("incipit\.claudeCode\.hasVisibleWebview",\(\)=>\{try\{for\(let __incipitSurface of [A-Za-z_$][\w$]*\.webviews\)if\(__incipitSurface\.isChatSurface&&__incipitSurface\.isVisible\(\)\)return!0;return!1\}catch\(__incipitShapeError\)\{return!0\}\}\)/;
const IMPLICIT_SELECTION_SEND_BRANCH_PATTERN =
  /if\((?!\!1&&)([^;{}]*\bthis\.lastSentSelection\b[^;{}]*\bthis\.selection\.value\b[^;{}]*)\)([A-Za-z_$][\w$]*)=this\.selection\.value,this\.lastSentSelection=\2;/g;
const IMPLICIT_SELECTION_SEND_PATCHED_BRANCH_RE =
  /if\(!1&&[^;{}]*\bthis\.lastSentSelection\b[^;{}]*\bthis\.selection\.value\b[^;{}]*\)([A-Za-z_$][\w$]*)=this\.selection\.value,this\.lastSentSelection=\1;/g;
// Newer send() snapshots the selection at keypress. Bind both locals and
// the options object so an unrelated comparison cannot become a patch site.
const IMPLICIT_SELECTION_SNAPSHOT_PATTERN =
  /(let ([\w$]+),([\w$]+)=([\w$]+)\?\.atPress\?\4\.atPress\.selection:this\.selection\.value;)if\(([^;{}]*\bthis\.lastSentSelection,\3\)[^;{}]*)\)\2=\3,this\.lastSentSelection=\2,this\.selectionOnItsWay=void 0,[\w$]+=\2!==void 0;/g;
const STREAM_UNHANDLED_CASE_PATTERN =
  /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{throw Error\(\3\?\?`Unhandled case: \$\{\2\}`\)\}/g;
const STREAM_UNHANDLED_CASE_PATCHED_RE =
  /function [A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\)\{try\{var __incipitCase=[\s\S]{0,500}ignored unknown Claude stream case/;
const STREAM_DELTA_SWITCH_PATTERN =
  /function [A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\)\{let [A-Za-z_$][\w$]*=[A-Za-z_$][\w$]*\.delta;switch\([A-Za-z_$][\w$]*\.type\)\{/g;
// SessionState still exposes the same signals across 2.1.145 -> 2.1.170, but
// the bundled Preact signal effect helper keeps getting renamed (`j4` -> `G4`
// -> `Ao`) and neighbors keep moving: 2.1.154 moved the effect into the
// constructor, 2.1.170 appended a new userDialogResolved effect after it. So
// the anchor is the settings-error effect block ONLY — capture the local
// effect helper from it, and never encode surrounding context (a trailing
// constructor `}` or `isOffline` adjacency) into the anchor or the patched
// check; that adjacency is exactly what broke on 2.1.170 (2026-06-09).
const HOST_STATE_BRIDGE_PATTERN =
  /(([A-Za-z_$][\w$]*)\(\(\)=>\{if\(\(this\.config\.value\?\.claudeSettings\?\.errors\?\?\[\]\)\.length===0&&this\.dismissedSettingsErrorsKey\.value\)this\.dismissedSettingsErrorsKey\.value=null\}\))/g;
const HOST_STATE_BRIDGE_PATCHED_RE =
  /,[A-Za-z_$][\w$]*\(\(\)=>\{globalThis\.__incipitPublishHostState&&globalThis\.__incipitPublishHostState\(this,"signal"\)\}\)/;
const HOST_STATE_BRIDGE_BROKEN_RE =
  /(([A-Za-z_$][\w$]*)\(\(\)=>\{if\(\(this\.config\.value\?\.claudeSettings\?\.errors\?\?\[\]\)\.length===0&&this\.dismissedSettingsErrorsKey\.value\)this\.dismissedSettingsErrorsKey\.value=null\}\)),[A-Za-z_$][\w$]*\(\(\)=>\{globalThis\.__incipitPublishHostState&&globalThis\.__incipitPublishHostState\(this,"signal"\)\}\)(?=isOffline)/g;

const ENHANCE_SCRIPT_TAG_RE =
  /<script nonce="\$\{[^}]+\}" src="\$\{[^}]*enhance\.js[^}]*\}"(?: type="module")?><\/script>/g;

// Remove any previous badge IIFE from the old view/panel paths before
// reinjecting at the centralized `Z5` comm constructor.
const BADGE_STRIP_VIEW_RE =
  /(resolveWebviewView\(K,V,B\)\{let j=\{isVisible:\(\)=>K\.visible\};this\.webviews\.add\(j\),)\(\(\)=>\{[\s\S]*?__cceBadge[\s\S]*?\}\)\(\),(?=K\.webview\.options=)/;
const BADGE_STRIP_PANEL_RE =
  /(setupPanel\(K,V,B,j\)\{let G=\{isVisible:\(\)=>K\.visible\};this\.webviews\.add\(G\);)\(\(\)=>\{[\s\S]*?__cceBadge[\s\S]*?\}\)\(\);/;
const BADGE_REQUIRE_VIEW_RE =
  /(resolveWebviewView\(K,V,B\)\{let j=\{isVisible:\(\)=>K\.visible\};this\.webviews\.add\(j\),)require\("\.\/webview\/host-badge\.cjs"\)\.attach\(K(?:,P0)?\),/;
const BADGE_REQUIRE_PANEL_RE =
  /(setupPanel\(K,V,B,j\)\{let G=\{isVisible:\(\)=>K\.visible\};this\.webviews\.add\(G\);)require\("\.\/webview\/host-badge\.cjs"\)\.attach\(K(?:,P0)?\);/;
const BADGE_COMM_ATTACH_LITERAL = HOST_BADGE_COMM_ATTACH;

// Give the host's Monaco diff editor an incipit-owned theme, font, and gutter.
// Older Claude Code builds hard-code both inline and expanded Edit diff editors
// to `theme:"vs-dark"` and `fontSize:12`, which makes warm-white render a dark
// Monaco island using the default editor font, and `lineNumbers:"off"`, which
// leaves inline diff rows with `--` placeholders instead of a useful gutter.
// We patch those options to use a bundled GitHub-like Monaco theme, Rec Mono
// Linear, Monaco's native line-number geometry, and a zero-width
// `lineDecorationsWidth` lane. That last option removes the 10px +/- glyph
// column Monaco keeps between the line numbers and code; with incipit's own
// diff gutter overlay, leaving the lane in place creates an uncolored seam in
// changed rows. The theme helper is installed in the generated webview preamble
// and falls back to Monaco's built-in `vs` / `vs-dark` themes if the private
// bundle shape changes.
const WEBVIEW_CONFIG_RE =
  /^\/\/ incipit webview config \(generated at apply; do not edit\)\r?\n[\s\S]*?\r?\n\r?\n/;
const INSTALL_MANIFEST_RE =
  /globalThis\.__incipitInstallManifest = Object\.freeze\([\s\S]*?\);\r?\n/;
const MONACO_DIFF_LIGHT_THEME = 'incipit-github-light';
const MONACO_DIFF_DARK_THEME = 'incipit-github-dark';
const MONACO_DIFF_INK_THEME = 'incipit-ink-black';
const MONACO_DIFF_THEME_FALLBACK_EXPR =
  '(globalThis.__incipitConfig&&globalThis.__incipitConfig.theme&&globalThis.__incipitConfig.theme.palette==="warm-white"?"vs":"vs-dark")';
const MONACO_DIFF_THEME_EXPR =
  `(globalThis.__incipitPickMonacoDiffTheme?globalThis.__incipitPickMonacoDiffTheme(m$):${MONACO_DIFF_THEME_FALLBACK_EXPR})`;
// ---- Monaco diff option anchors (span-scoped, 2026-06-09) ----
// Anchor law: every Monaco option patch first locates the two
// `.createDiffEditor(<node>,{...})` option objects via the business-literal
// seed `.createDiffEditor(` plus brace matching, then rewrites only its own
// option's minimal span inside that object. Never anchor on neighboring
// options, option order, or `[\s\S]{0,N}` context windows — the pre-2026-06-09
// anchors did exactly that and would break the moment upstream inserted or
// reordered an option (same failure class as the 2.1.170 bridge anchor).
const MONACO_DIFF_FONT_FAMILY_OPTIONS =
  'fontFamily:"\'Rec Mono Linear\', Consolas, Monaco, \'Courier New\', monospace",fontLigatures:false,fontVariations:"\\"MONO\\" 1, \\"CASL\\" 0, \\"slnt\\" 0"';
const MONACO_DIFF_FONT_FAMILY_PATCHED_RE = /fontFamily:"'Rec Mono Linear'/g;
const MONACO_DIFF_LINE_NUMBERS_OFF_RE = /lineNumbers:"off"/g;
const MONACO_DIFF_LINE_NUMBERS_LEGACY_ON_RE = /lineNumbers:"on"(?!,lineDecorationsWidth:0)/g;
const MONACO_DIFF_LINE_NUMBERS_PATCHED_RE = /lineNumbers:"on",lineDecorationsWidth:0/g;
const MONACO_DIFF_WORD_WRAP_ON_RE = /wordWrap:"on"/g;
const MONACO_DIFF_WORD_WRAP_OFF_RE = /wordWrap:"off"/g;
const MONACO_DIFF_OVERVIEW_ON_RE = /renderOverviewRuler:!0/g;
const MONACO_DIFF_OVERVIEW_OFF_RE = /renderOverviewRuler:!1/g;
const MONACO_DIFF_SIDE_BY_SIDE_ON_RE = /renderSideBySide:!0/g;
const MONACO_DIFF_SIDE_BY_SIDE_OFF_RE = /renderSideBySide:!1/g;
// Span classifiers, grounded on real bundles (2.1.121–2.1.170): the inline
// preview editor carries `lightbulb:{enabled:...}` and a hidden scrollbar;
// the expanded modal editor has no lightbulb and an auto scrollbar.
const MONACO_DIFF_INLINE_MARK_RE = /lightbulb:\{enabled:/;
const MONACO_DIFF_MODAL_MARK_RE = /scrollbar:\{vertical:"auto"/;
const MONACO_DIFF_INLINE_RESIZE_HARDCODED_RE =
  /([\w$]+)\(!([\w$]+)\),([\w$]+)\.updateOptions\(\{renderSideBySide:\2\}\)/g;
const MONACO_DIFF_INLINE_RESIZE_PATCHED_RE =
  /[\w$]+\(!0\),[\w$]+\.updateOptions\(\{renderSideBySide:!1\}\)/g;
const MONACO_DIFF_MODAL_SCROLLBAR_AUTO_RE =
  /scrollbar:\{vertical:"auto",horizontal:"auto"\}/g;
const MONACO_DIFF_MODAL_SCROLLBAR_LEGACY_HIDDEN_RE =
  /scrollbar:\{vertical:"auto",horizontal:"hidden"\}/g;
const MONACO_DIFF_THEMES = (() => {
  const themes = {
  [MONACO_DIFF_LIGHT_THEME]: {
    base: 'vs',
    inherit: true,
    rules: [
      // Syntax foregrounds mirror highlight.js `vs.min.css`; diff line and
      // char backgrounds below intentionally stay GitHub-like. Do not use
      // pure #ff0000 for attributes here: it collapses on removed-char red.
      { token: '', foreground: '000000' },
      // Monaco's built-in `vs` theme styles Markdown `strong` as bold and
      // `emphasis` as italic. Diff editors show source text, not rendered
      // Markdown, so reset typographic token styles to regular weight/slant.
      { token: 'strong', fontStyle: '' },
      { token: 'emphasis', fontStyle: '' },
      { token: 'bold', fontStyle: '' },
      { token: 'italic', fontStyle: '' },
      { token: 'markup.bold', fontStyle: '' },
      { token: 'markup.italic', fontStyle: '' },
      { token: 'markup.heading', fontStyle: '' },
      { token: 'heading', fontStyle: '' },
      { token: 'comment', foreground: '008000' },
      { token: 'quote', foreground: '008000' },
      { token: 'variable', foreground: '008000' },
      { token: 'variable.predefined', foreground: '008000' },
      { token: 'keyword', foreground: '0000ff' },
      { token: 'operator', foreground: '0000ff' },
      { token: 'name', foreground: '0000ff' },
      { token: 'tag', foreground: '0000ff' },
      { token: 'selector', foreground: '0000ff' },
      { token: 'constant', foreground: 'a31515' },
      { token: 'literal', foreground: 'a31515' },
      { token: 'number', foreground: 'a31515' },
      { token: 'string', foreground: 'a31515' },
      { token: 'type', foreground: 'a31515' },
      { token: 'class', foreground: 'a31515' },
      { token: 'interface', foreground: 'a31515' },
      { token: 'namespace', foreground: 'a31515' },
      { token: 'function', foreground: 'a31515' },
      { token: 'attribute.name', foreground: 'a31515' },
      { token: 'attribute.value', foreground: 'a31515' },
      { token: 'regexp', foreground: 'a31515' },
      { token: 'meta', foreground: '2b91af' },
      { token: 'delimiter', foreground: '000000' },
    ],
    colors: {
      'editor.background': '#e6e4de',
      'editor.foreground': '#1f2328',
      'editorGutter.background': '#e6e4de',
      'editorLineNumber.foreground': '#6e7781',
      'editorLineNumber.activeForeground': '#24292f',
      'editor.lineHighlightBackground': '#00000000',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#0969da30',
      'editor.inactiveSelectionBackground': '#0969da20',
      'editorIndentGuide.background1': '#00000000',
      'editorIndentGuide.activeBackground1': '#00000000',
      'editorWhitespace.foreground': '#6e778155',
      'diffEditor.insertedLineBackground': '#dafbe180',
      'diffEditor.removedLineBackground': '#ffebe980',
      'diffEditor.insertedTextBackground': '#aceebb99',
      'diffEditor.removedTextBackground': '#ff818266',
      'diffEditor.border': '#d0d7de',
      'diffEditor.diagonalFill': '#d0d7de33',
      'scrollbarSlider.background': '#b0b0ae80',
      'scrollbarSlider.hoverBackground': '#8a8a8880',
      'scrollbarSlider.activeBackground': '#6f6f6d99',
    },
  },
  [MONACO_DIFF_DARK_THEME]: {
    base: 'vs-dark',
    inherit: true,
    rules: [
      // Syntax foregrounds mirror highlight.js `vs2015.min.css`; diff line
      // and char backgrounds below intentionally stay GitHub-like.
      { token: '', foreground: 'dcdcdc' },
      // Monaco's built-in `vs-dark` theme styles Markdown `strong` as bold
      // and `emphasis` as italic. Diff editors show source text, not rendered
      // Markdown, so reset typographic token styles to regular weight/slant.
      { token: 'strong', fontStyle: '' },
      { token: 'emphasis', fontStyle: '' },
      { token: 'bold', fontStyle: '' },
      { token: 'italic', fontStyle: '' },
      { token: 'markup.bold', fontStyle: '' },
      { token: 'markup.italic', fontStyle: '' },
      { token: 'markup.heading', fontStyle: '' },
      { token: 'heading', fontStyle: '' },
      { token: 'comment', foreground: '57a64a' },
      { token: 'quote', foreground: '57a64a' },
      { token: 'doctag', foreground: '608b4e' },
      { token: 'keyword', foreground: '569cd6' },
      { token: 'operator', foreground: '569cd6' },
      { token: 'literal', foreground: '569cd6' },
      { token: 'name', foreground: '569cd6' },
      { token: 'symbol', foreground: '569cd6' },
      { token: 'link', foreground: '569cd6' },
      { token: 'type', foreground: '4ec9b0' },
      { token: 'type.identifier', foreground: '4ec9b0' },
      { token: 'number', foreground: 'b8d7a3' },
      { token: 'class', foreground: 'b8d7a3' },
      { token: 'interface', foreground: 'b8d7a3' },
      { token: 'namespace', foreground: 'b8d7a3' },
      { token: 'string', foreground: 'd69d85' },
      { token: 'regexp', foreground: '9a5334' },
      { token: 'tag', foreground: '9b9b9b' },
      { token: 'meta', foreground: '9b9b9b' },
      { token: 'attribute.name', foreground: '9cdcfe' },
      { token: 'attribute.value', foreground: 'd69d85' },
      { token: 'variable', foreground: 'bd63c5' },
      { token: 'variable.predefined', foreground: 'bd63c5' },
      { token: 'function', foreground: 'dcdcdc' },
      { token: 'delimiter', foreground: 'dcdcdc' },
    ],
    colors: {
      'editor.background': '#272727',
      'editor.foreground': '#e6edf3',
      'editorGutter.background': '#272727',
      'editorLineNumber.foreground': '#8b949e',
      'editorLineNumber.activeForeground': '#e6edf3',
      'editor.lineHighlightBackground': '#ffffff08',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#2f81f766',
      'editor.inactiveSelectionBackground': '#2f81f733',
      'editorIndentGuide.background1': '#00000000',
      'editorIndentGuide.activeBackground1': '#00000000',
      'editorWhitespace.foreground': '#8b949e55',
      'diffEditor.insertedLineBackground': '#23863633',
      'diffEditor.removedLineBackground': '#da363333',
      'diffEditor.insertedTextBackground': '#2ea04366',
      'diffEditor.removedTextBackground': '#f8514966',
      'diffEditor.border': '#30363d',
      'diffEditor.diagonalFill': '#30363d66',
      'scrollbarSlider.background': '#3c3c3c80',
      'scrollbarSlider.hoverBackground': '#5a5a5a80',
      'scrollbarSlider.activeBackground': '#6a6a6a99',
    },
  },
  };
  themes[MONACO_DIFF_INK_THEME] = {
    base: 'vs-dark',
    inherit: true,
    rules: themes[MONACO_DIFF_DARK_THEME].rules,
    colors: {
      ...themes[MONACO_DIFF_DARK_THEME].colors,
      'editor.background': '#1a1b1c',
      'editor.foreground': '#fbfbfc',
      'editorGutter.background': '#1a1b1c',
      'editorLineNumber.foreground': '#838484',
      'editorLineNumber.activeForeground': '#c7c6c7',
      'diffEditor.border': '#ffffff1a',
      'diffEditor.diagonalFill': '#ffffff10',
      'scrollbarSlider.background': '#2c2c2d80',
      'scrollbarSlider.hoverBackground': '#44444580',
      'scrollbarSlider.activeBackground': '#55555699',
    },
  };
  return Object.freeze(themes);
})();

// Remove the legacy module-load diagnostic probe.
const LEGACY_MODLOAD_RE =
  /try\{require\('fs'\)\.appendFileSync\([^)]*MODULE LOADED[^)]*\)\}catch\(e\)\{\};/g;

// ============================================================
// platform paths
// ============================================================

function extensionRoot(home) {
  return path.join(home || os.homedir(), '.vscode', 'extensions');
}

// Default location of the host's user settings.json — used only as a
// fallback when no explicit `settingsPath` is threaded through. With the
// new multi-target system the explicit path is the norm; this default
// remains as a backstop for early callers and for the legacy
// "single host, default VS Code" detection path.
function vscodeUserSettingsPath() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appdata = process.env.APPDATA || home;
    return path.join(appdata, 'Code', 'User', 'settings.json');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json');
  }
  // Linux, FreeBSD, and other XDG-style platforms.
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'Code', 'User', 'settings.json');
}

function inferSettingsPathFromExtensionsDir(extensionsDir) {
  if (!extensionsDir) return null;
  try {
    const { deriveSettingsPathFromExtensionsDir } = require('./host-detect');
    return deriveSettingsPathFromExtensionsDir(extensionsDir);
  } catch (_) {
    return null;
  }
}

function userFontDir() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const lad = process.env.LOCALAPPDATA || home;
    return path.join(lad, 'Microsoft', 'Windows', 'Fonts');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Fonts');
  }
  return path.join(home, '.local', 'share', 'fonts');
}

// ============================================================
// extension discovery
// ============================================================

function parseVersion(dirName) {
  const m = dirName.match(VERSION_RE);
  if (!m) return [];
  return m[1].split('.').map(x => parseInt(x, 10));
}

function compareVersionTuples(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] === undefined ? 0 : a[i];
    const bv = b[i] === undefined ? 0 : b[i];
    if (av !== bv) return av - bv;
  }
  return 0;
}

function buildTarget(extensionDir, settingsPath) {
  const extensionJsPath = path.join(extensionDir, 'extension.js');
  const webviewIndexJsPath = path.join(extensionDir, 'webview', 'index.js');
  if (!fs.existsSync(extensionJsPath)) {
    throw new Error(`未找到 Claude Code 扩展入口文件:${extensionJsPath}`);
  }
  if (!fs.existsSync(webviewIndexJsPath)) {
    throw new Error(`未找到 Claude Code WebView 入口文件:${webviewIndexJsPath}`);
  }
  const v = parseVersion(path.basename(extensionDir));
  return {
    extensionDir,
    extensionJsPath,
    webviewIndexJsPath,
    enhanceJsPath: path.join(extensionDir, 'webview', ENHANCE_TARGET_NAME),
    settingsPath: settingsPath || vscodeUserSettingsPath(),
    version: v.length ? v.join('.') : 'unknown',
  };
}

// Locate the latest Claude Code extension under a given extensions root.
//
// Accepts:
//   - a string (legacy positional `home` arg): treated as the user's HOME
//     directory; extensions are looked up under `<home>/.vscode/extensions`.
//   - an object `{ extensionsDir, settingsPath, home }`: explicit
//     extensions directory takes priority; `home` is the legacy fallback.
//
// The returned target carries `settingsPath` from the supplied options
// (or the platform-default `vscodeUserSettingsPath()` if absent), which
// is then threaded into apply / backup / restore.
function findLatestClaudeCodeExtension(arg) {
  let extensionsDir = null;
  let settingsPath = null;
  let home = null;
  if (typeof arg === 'string') {
    home = arg;
  } else if (arg && typeof arg === 'object') {
    extensionsDir = arg.extensionsDir || null;
    settingsPath = arg.settingsPath || null;
    home = arg.home || null;
  }
  const root = extensionsDir || extensionRoot(home);
  if (!fs.existsSync(root)) {
    throw new Error(`未找到扩展目录:${root}`);
  }
  const names = fs.readdirSync(root)
    .filter(n => n.startsWith(CLAUDE_CODE_EXTENSION_PREFIX));
  const candidates = [];
  for (const n of names) {
    const p = path.join(root, n);
    try {
      if (fs.statSync(p).isDirectory()) candidates.push(p);
    } catch (_) {}
  }
  if (!candidates.length) {
    throw new Error('未检测到 Claude Code 扩展。');
  }
  candidates.sort((a, b) => {
    const cmp = compareVersionTuples(
      parseVersion(path.basename(a)),
      parseVersion(path.basename(b)),
    );
    if (cmp !== 0) return cmp;
    return fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs;
  });
  const inferredSettingsPath = settingsPath || inferSettingsPathFromExtensionsDir(root);
  return buildTarget(candidates[candidates.length - 1], inferredSettingsPath);
}

// ============================================================
// asset copying
// ============================================================

function resourceFilePath(resourceRoot, relativePath) {
  const p = path.join(resourceRoot, relativePath);
  if (!fs.existsSync(p)) {
    throw new Error(`未找到内置资源文件:${p}`);
  }
  return p;
}

// Copy by content. Preserve mtime and return whether a write occurred.
//
// Fast path: if the destination already exists with the same size and mtime
// as the source, skip reading both files entirely. Previously this function
// always read both files in full on every install, which multiplied the
// hundred-plus KaTeX / hljs / font bundle files into hundreds of megabytes
// of redundant I/O on the common "nothing changed" path.
function copyIfChanged(srcPath, dstPath) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  let srcStat;
  try { srcStat = fs.statSync(srcPath); } catch { srcStat = null; }
  if (srcStat && fs.existsSync(dstPath)) {
    try {
      const dstStat = fs.statSync(dstPath);
      // Use a 1-second tolerance. Windows NTFS stores timestamps at 100ns
      // resolution but Node's `utimesSync` rounds through floating-point
      // milliseconds, and FAT32/exFAT only have 2-second granularity.
      if (dstStat.size === srcStat.size &&
          Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 1000) {
        return false;
      }
    } catch { /* fall through to byte compare */ }
  }
  const srcBytes = fs.readFileSync(srcPath);
  if (fs.existsSync(dstPath)) {
    try {
      const dstBytes = fs.readFileSync(dstPath);
      if (dstBytes.equals(srcBytes)) {
        // Content identical but stat differs — refresh mtime so the fast
        // path catches it next run.
        if (srcStat) {
          try { fs.utimesSync(dstPath, srcStat.atime, srcStat.mtime); } catch (_) {}
        }
        return false;
      }
    } catch { /* fall through to write */ }
  }
  atomicWrite(dstPath, srcBytes);
  if (srcStat) {
    try { fs.utimesSync(dstPath, srcStat.atime, srcStat.mtime); } catch (_) {}
  }
  return true;
}

// Copy with a text transform. Used for enhance.js (prepends a frozen
// `globalThis.__incipitConfig` preamble) and theme.css (appends a `:root`
// block carrying the body font-size). Transforms are pure functions of
// source content + user config, so destination equality with the
// transformed string is a perfect idempotency check.
function copyWithTransform(srcPath, dstPath, transform) {
  const srcContent = fs.readFileSync(srcPath, 'utf8');
  const transformed = transform(srcContent);
  if (fs.existsSync(dstPath)) {
    try {
      const existing = fs.readFileSync(dstPath, 'utf8');
      if (existing === transformed) return false;
    } catch (_) { /* fall through to write */ }
  }
  atomicWrite(dstPath, transformed);
  return true;
}

// Prove a patch did not corrupt a host bundle before it reaches disk.
//
// Only assert when the pristine bundle itself parses. If upstream ever ships
// syntax this Node cannot handle (an ESM bundle, newer language features),
// refusing to apply would be a false alarm about someone else's file. But when
// the original parsed and ours does not, the corruption is unambiguously
// incipit's — and a corrupt `webview/index.js` blanks the Claude Code panel
// with no in-product way back, so this fails closed rather than shipping it.
function assertPatchedBundleParses(originalText, patchedText, targetPath) {
  if (patchedText === originalText) return;
  try {
    new vm.Script(originalText, { filename: targetPath });
  } catch (_) {
    return;
  }
  try {
    new vm.Script(patchedText, { filename: targetPath });
  } catch (exc) {
    throw new Error(
      `incipit 生成的 ${path.basename(targetPath)} 不是合法 JavaScript,已中止写入以保护宿主: ${exc.message}`,
    );
  }
}

function assertCustomIconBytes(bytes, label) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new Error(`Invalid custom icon bytes for ${label}.`);
  }
}

function validateCustomIconApplyInputs(preparedCustomIcon, officialIconPayloads) {
  if (!preparedCustomIcon || typeof preparedCustomIcon !== 'object') {
    throw new Error('A prepared custom icon plan is required.');
  }
  if (preparedCustomIcon.sourceType !== 'svg' && preparedCustomIcon.sourceType !== 'png') {
    throw new Error('The prepared custom icon has an invalid source type.');
  }
  if (typeof preparedCustomIcon.sourcePath !== 'string' || !path.isAbsolute(preparedCustomIcon.sourcePath)) {
    throw new Error('The prepared custom icon has an invalid source path.');
  }
  if (!/^[a-f0-9]{64}$/.test(String(preparedCustomIcon.sourceSha256 || ''))) {
    throw new Error('The prepared custom icon has an invalid source fingerprint.');
  }
  if (!Array.isArray(preparedCustomIcon.slots)) {
    throw new Error('The prepared custom icon has no slot plan.');
  }

  const customSlots = new Map();
  for (const slot of preparedCustomIcon.slots) {
    if (!slot || !CUSTOM_ICON_NAMES.includes(slot.name)) {
      throw new Error('The prepared custom icon contains an unknown slot.');
    }
    if (customSlots.has(slot.name)) {
      throw new Error(`The prepared custom icon repeats ${slot.name}.`);
    }
    assertCustomIconBytes(slot.bytes, slot.name);
    customSlots.set(slot.name, slot.bytes);
  }
  const expectedCustomNames = preparedCustomIcon.sourceType === 'svg'
    ? SVG_ICON_NAMES
    : CUSTOM_ICON_NAMES;
  if (customSlots.size !== expectedCustomNames.length ||
      expectedCustomNames.some(name => !customSlots.has(name))) {
    throw new Error('The prepared custom icon does not cover the required slots.');
  }

  if (!Array.isArray(officialIconPayloads)) {
    throw new Error('Verified official icon payloads are required before custom icon apply.');
  }
  const officialSlots = new Map();
  for (const payload of officialIconPayloads) {
    if (!payload || !CUSTOM_ICON_NAMES.includes(payload.name)) {
      throw new Error('The official icon restore payload contains an unknown slot.');
    }
    if (officialSlots.has(payload.name)) {
      throw new Error(`The official icon restore payload repeats ${payload.name}.`);
    }
    if (payload.existedBefore !== true && payload.existedBefore !== false) {
      throw new Error(`The official icon restore payload has an invalid state for ${payload.name}.`);
    }
    if (payload.existedBefore) assertCustomIconBytes(payload.bytes, `official ${payload.name}`);
    else if (payload.bytes !== null) {
      throw new Error(`The official icon restore payload must be empty for absent slot ${payload.name}.`);
    }
    officialSlots.set(payload.name, payload);
  }
  if (officialSlots.size !== CUSTOM_ICON_NAMES.length ||
      CUSTOM_ICON_NAMES.some(name => !officialSlots.has(name))) {
    throw new Error('The official icon restore payload does not cover all four slots.');
  }

  return Object.freeze({
    sourcePath: preparedCustomIcon.sourcePath,
    sourceType: preparedCustomIcon.sourceType,
    sourceSha256: preparedCustomIcon.sourceSha256,
    files: Object.freeze(CUSTOM_ICON_NAMES.map(name => {
      const customBytes = customSlots.get(name);
      if (customBytes) {
        return Object.freeze({ name, bytes: customBytes, mode: 'custom' });
      }
      if (name !== PNG_ICON_NAME || preparedCustomIcon.sourceType !== 'svg') {
        throw new Error(`No custom or official operation was produced for ${name}.`);
      }
      const official = officialSlots.get(name);
      return Object.freeze({
        name,
        bytes: official.existedBefore ? official.bytes : null,
        mode: 'official-restored',
      });
    })),
  });
}

function inspectCustomIconDestination(resourcesDir, name) {
  const destination = path.join(resourcesDir, name);
  const stat = lstatCustomIconEntry(destination);
  if (!stat) {
    return { name, destination, existedBefore: false, bytes: null, fileIdentity: null };
  }
  const entry = inspectRegularCustomIcon(destination, 'Custom icon destination');
  return {
    name,
    destination,
    existedBefore: true,
    bytes: entry.bytes,
    fileIdentity: entry.fileIdentity,
  };
}

function inspectCustomIconResources(resourcesDir) {
  if (!fs.existsSync(resourcesDir)) {
    throw new Error(`Custom icon resources directory does not exist: ${resourcesDir}`);
  }
  const stat = fs.lstatSync(resourcesDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Custom icon resources path is not a regular directory: ${resourcesDir}`);
  }
  const realpath = (fs.realpathSync.native || fs.realpathSync)(resourcesDir);
  return {
    path: resourcesDir,
    realpath,
    dev: String(stat.dev),
    ino: String(stat.ino),
  };
}

function customIconResourceIdentitiesMatch(left, right) {
  return Boolean(left && right && left.path === right.path && left.realpath === right.realpath &&
    left.dev === right.dev && left.ino === right.ino);
}

function assertCustomIconResourcesCurrent(identity, phase = 'apply') {
  let current;
  try {
    current = inspectCustomIconResources(identity.path);
  } catch (exc) {
    throw new Error(`Custom icon resources directory changed during ${phase}: ${identity.path} (${exc.message})`);
  }
  if (!customIconResourceIdentitiesMatch(current, identity)) {
    throw new Error(`Custom icon resources directory changed during ${phase}: ${identity.path}`);
  }
}

function customIconTransactionPath(destination, role) {
  return path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.incipit-${role}-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
  );
}

function lstatCustomIconEntry(destination) {
  try {
    return fs.lstatSync(destination);
  } catch (exc) {
    if (exc && exc.code === 'ENOENT') return null;
    throw exc;
  }
}

function customIconFileIdentity(stat) {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    mode: String(stat.mode),
    size: String(stat.size),
    mtimeMs: String(stat.mtimeMs),
  };
}

function customIconPermissions(fileIdentity) {
  const mode = Number(fileIdentity && fileIdentity.mode);
  return Number.isInteger(mode) ? (mode & 0o777) : 0o644;
}

function customIconFileIdentitiesMatch(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.mode === right.mode && left.size === right.size && left.mtimeMs === right.mtimeMs);
}

function inspectRegularCustomIcon(destination, label) {
  const stat = fs.lstatSync(destination);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${destination}`);
  }
  const fileIdentity = customIconFileIdentity(stat);
  const bytes = fs.readFileSync(destination);
  const statAfterRead = fs.lstatSync(destination);
  if (statAfterRead.isSymbolicLink() || !statAfterRead.isFile() ||
      !customIconFileIdentitiesMatch(fileIdentity, customIconFileIdentity(statAfterRead))) {
    throw new Error(`${label} changed while it was being read: ${destination}`);
  }
  return { bytes, fileIdentity };
}

function restoreClaimedCustomIcon(claimPath, destination) {
  if (lstatCustomIconEntry(destination)) return false;
  try {
    fs.linkSync(claimPath, destination);
  } catch (exc) {
    if (exc && exc.code === 'EEXIST') return false;
    throw exc;
  }
  fs.unlinkSync(claimPath);
  return true;
}

function restoreMovedCustomIconEntry(movedPath, destination) {
  if (lstatCustomIconEntry(destination)) return false;
  const stat = fs.lstatSync(movedPath);
  if (!stat.isSymbolicLink() && stat.isFile()) {
    return restoreClaimedCustomIcon(movedPath, destination);
  }
  try {
    fs.renameSync(movedPath, destination);
    return true;
  } catch (exc) {
    if (exc && ['EEXIST', 'ENOTEMPTY'].includes(exc.code)) return false;
    throw exc;
  }
}

function rollbackLinkedCustomIcon(destination, expectedSnapshot) {
  let current;
  try {
    current = inspectRegularCustomIcon(destination, 'Custom icon rollback candidate');
  } catch (_) {
    throw new Error(`Custom icon destination changed during rollback: ${destination}`);
  }
  if (!current.bytes.equals(expectedSnapshot.bytes) ||
      !customIconFileIdentitiesMatch(current.fileIdentity, expectedSnapshot.fileIdentity)) {
    throw new Error(`Custom icon destination changed during rollback: ${destination}`);
  }

  const rollbackPath = customIconTransactionPath(destination, 'abort');
  fs.renameSync(destination, rollbackPath);
  try {
    const claimed = inspectRegularCustomIcon(rollbackPath, 'Custom icon rollback candidate');
    if (!claimed.bytes.equals(expectedSnapshot.bytes) ||
        !customIconFileIdentitiesMatch(claimed.fileIdentity, expectedSnapshot.fileIdentity)) {
      throw new Error(`Custom icon destination changed during rollback: ${destination}`);
    }
  } catch (exc) {
    let restored = false;
    try { restored = restoreMovedCustomIconEntry(rollbackPath, destination); }
    catch (restoreExc) {
      throw new Error(
        `Custom icon destination changed during rollback and could not be restored: ${destination} (${restoreExc.message})`,
      );
    }
    if (!restored) {
      throw new Error(`Custom icon destination changed during rollback and could not be restored: ${destination}`);
    }
    throw exc;
  }
  fs.unlinkSync(rollbackPath);
}

function atomicReplaceCustomIcon(
  snapshot,
  desiredBytes,
  resourcesIdentity,
  phase = 'apply',
  desiredMode = null,
) {
  if (desiredBytes !== null && !Buffer.isBuffer(desiredBytes)) {
    throw new Error(`Custom icon operation has invalid bytes for ${snapshot.name}.`);
  }
  assertCustomIconResourcesCurrent(resourcesIdentity, phase);
  assertCustomIconSnapshotCurrent(snapshot, resourcesIdentity, phase);
  if (snapshot.existedBefore && desiredBytes !== null && snapshot.bytes.equals(desiredBytes)) {
    return { written: false, resultingSnapshot: snapshot };
  }
  if (!snapshot.existedBefore && desiredBytes === null) {
    return { written: false, resultingSnapshot: snapshot };
  }

  let stagePath = null;
  let claimPath = null;
  let destinationLinked = false;
  let stageEntry = null;
  try {
    if (desiredBytes !== null) {
      stagePath = customIconTransactionPath(snapshot.destination, 'stage');
      const stageMode = desiredMode === null
        ? (snapshot.existedBefore ? customIconPermissions(snapshot.fileIdentity) : 0o644)
        : desiredMode;
      fs.writeFileSync(stagePath, desiredBytes, { flag: 'wx', mode: stageMode });
      fs.chmodSync(stagePath, stageMode);
      stageEntry = inspectRegularCustomIcon(stagePath, 'Custom icon staging file');
      if (!stageEntry.bytes.equals(desiredBytes)) {
        throw new Error(`Custom icon staging verification failed: ${snapshot.destination}`);
      }
    }

    // The second comparison is intentional: staging and test hooks widen the
    // preflight-to-commit interval. Moving an existing entry into a private
    // claim then verifying it turns the final replacement into a CAS instead
    // of overwriting whatever happens to be at the path.
    assertCustomIconResourcesCurrent(resourcesIdentity, phase);
    assertCustomIconSnapshotCurrent(snapshot, resourcesIdentity, phase);
    if (snapshot.existedBefore) {
      claimPath = customIconTransactionPath(snapshot.destination, 'claim');
      fs.renameSync(snapshot.destination, claimPath);
      const claimed = inspectRegularCustomIcon(claimPath, 'Claimed custom icon destination');
      if (!claimed.bytes.equals(snapshot.bytes) ||
          !customIconFileIdentitiesMatch(claimed.fileIdentity, snapshot.fileIdentity)) {
        throw new Error(`Custom icon destination changed during ${phase}: ${snapshot.destination}`);
      }
    }

    assertCustomIconResourcesCurrent(resourcesIdentity, phase);
    if (lstatCustomIconEntry(snapshot.destination)) {
      throw new Error(`Custom icon destination changed during ${phase}: ${snapshot.destination}`);
    }

    if (desiredBytes === null) {
      fs.unlinkSync(claimPath);
      claimPath = null;
      return {
        written: true,
        resultingSnapshot: {
          name: snapshot.name,
          destination: snapshot.destination,
          existedBefore: false,
          bytes: null,
          fileIdentity: null,
        },
      };
    }

    // linkSync is an exclusive create: unlike rename, it cannot overwrite a
    // file that a concurrent writer placed after the verified claim.
    fs.linkSync(stagePath, snapshot.destination);
    destinationLinked = true;
    fs.unlinkSync(stagePath);
    stagePath = null;
    if (claimPath) {
      fs.unlinkSync(claimPath);
      claimPath = null;
    }
    return {
      written: true,
      resultingSnapshot: {
        name: snapshot.name,
        destination: snapshot.destination,
        existedBefore: true,
        bytes: desiredBytes,
        fileIdentity: stageEntry.fileIdentity,
      },
    };
  } catch (exc) {
    const rollbackErrors = [];
    if (destinationLinked) {
      try {
        rollbackLinkedCustomIcon(snapshot.destination, {
          bytes: desiredBytes,
          fileIdentity: stageEntry && stageEntry.fileIdentity,
        });
      }
      catch (rollbackExc) { rollbackErrors.push(rollbackExc.message); }
    }
    let claimPresent = false;
    if (claimPath) {
      try { claimPresent = Boolean(lstatCustomIconEntry(claimPath)); }
      catch (inspectExc) {
        rollbackErrors.push(`Could not inspect ${claimPath}: ${inspectExc.message}`);
      }
    }
    if (claimPresent) {
      try {
        let claimMatchesSnapshot = false;
        try {
          const claim = inspectRegularCustomIcon(claimPath, 'Claimed custom icon destination');
          claimMatchesSnapshot = snapshot.existedBefore && claim.bytes.equals(snapshot.bytes) &&
            customIconFileIdentitiesMatch(claim.fileIdentity, snapshot.fileIdentity);
        } catch (_) {}
        if (claimMatchesSnapshot && lstatCustomIconEntry(snapshot.destination)) {
          fs.unlinkSync(claimPath);
          claimPath = null;
          throw new Error(`Custom icon destination changed during rollback: ${snapshot.destination}`);
        }
        if (!restoreMovedCustomIconEntry(claimPath, snapshot.destination)) {
          throw new Error(
            `Custom icon destination changed during rollback; the displaced entry was preserved at ${claimPath}`,
          );
        }
        claimPath = null;
      } catch (rollbackExc) {
        rollbackErrors.push(rollbackExc.message);
      }
    }
    let stagePresent = false;
    if (stagePath) {
      try { stagePresent = Boolean(lstatCustomIconEntry(stagePath)); }
      catch (inspectExc) {
        rollbackErrors.push(`Could not inspect ${stagePath}: ${inspectExc.message}`);
      }
    }
    if (stagePresent) {
      try { fs.unlinkSync(stagePath); }
      catch (cleanupExc) { rollbackErrors.push(`Could not remove ${stagePath}: ${cleanupExc.message}`); }
    }
    if (rollbackErrors.length) {
      const rollbackError = new Error(
        `Custom icon operation failed and rollback was incomplete: ${rollbackErrors.join('; ')}`,
      );
      rollbackError.code = 'INCIPIT_CUSTOM_ICON_ROLLBACK_FAILED';
      rollbackError.cause = exc;
      throw rollbackError;
    }
    throw exc;
  }
}

function restoreCustomIconSnapshot(snapshot, expectedSnapshot, resourcesIdentity) {
  atomicReplaceCustomIcon(
    expectedSnapshot,
    snapshot.existedBefore ? snapshot.bytes : null,
    resourcesIdentity,
    'rollback',
    snapshot.existedBefore ? customIconPermissions(snapshot.fileIdentity) : null,
  );
}

function customIconSnapshotsMatch(left, right) {
  if (!left || !right || left.name !== right.name ||
      left.destination !== right.destination || left.existedBefore !== right.existedBefore) {
    return false;
  }
  if (!left.existedBefore) {
    return left.bytes === null && right.bytes === null &&
      left.fileIdentity === null && right.fileIdentity === null;
  }
  return Buffer.isBuffer(left.bytes) && Buffer.isBuffer(right.bytes) && left.bytes.equals(right.bytes) &&
    customIconFileIdentitiesMatch(left.fileIdentity, right.fileIdentity);
}

function assertCustomIconSnapshotCurrent(snapshot, resourcesIdentity, phase = 'apply') {
  assertCustomIconResourcesCurrent(resourcesIdentity, phase);
  const stat = lstatCustomIconEntry(snapshot.destination);
  if (!snapshot.existedBefore) {
    if (stat) throw new Error(`Custom icon destination changed during ${phase}: ${snapshot.destination}`);
    return;
  }
  if (!stat) throw new Error(`Custom icon destination disappeared during ${phase}: ${snapshot.destination}`);
  const current = inspectRegularCustomIcon(snapshot.destination, 'Custom icon destination');
  if (!current.bytes.equals(snapshot.bytes) ||
      !customIconFileIdentitiesMatch(current.fileIdentity, snapshot.fileIdentity)) {
    throw new Error(`Custom icon destination changed during ${phase}: ${snapshot.destination}`);
  }
  assertCustomIconResourcesCurrent(resourcesIdentity, phase);
}

function inspectCustomIconTarget(target) {
  if (!target || typeof target.extensionDir !== 'string' || !path.isAbsolute(target.extensionDir)) {
    throw new Error('A valid extension target is required for custom icon apply.');
  }
  const resourcesDir = path.join(target.extensionDir, 'resources');
  const resourcesIdentity = inspectCustomIconResources(resourcesDir);
  const snapshots = CUSTOM_ICON_NAMES.map(name => inspectCustomIconDestination(resourcesDir, name));
  assertCustomIconResourcesCurrent(resourcesIdentity);
  return { resourcesDir, resourcesIdentity, snapshots };
}

function applyCustomIconPlan(target, validatedPlan, hooks = {}, preflight = null) {
  const { resourcesIdentity, snapshots } = inspectCustomIconTarget(target);
  if (preflight) {
    if (!customIconResourceIdentitiesMatch(resourcesIdentity, preflight.resourcesIdentity) ||
        !Array.isArray(preflight.snapshots) || preflight.snapshots.length !== snapshots.length ||
        snapshots.some((snapshot, index) => !customIconSnapshotsMatch(snapshot, preflight.snapshots[index]))) {
      throw new Error('Custom icon destinations changed after installer preflight.');
    }
  }
  const snapshotByName = new Map(snapshots.map(snapshot => [snapshot.name, snapshot]));
  const reportFiles = [];
  const mutations = [];
  try {
    for (let index = 0; index < validatedPlan.files.length; index += 1) {
      const operation = validatedPlan.files[index];
      const operationSnapshot = snapshotByName.get(operation.name);
      const destination = operationSnapshot.destination;
      if (typeof hooks.beforeSlot === 'function') hooks.beforeSlot(operation, index);
      assertCustomIconSnapshotCurrent(operationSnapshot, resourcesIdentity);
      if (typeof hooks.afterSlotCheck === 'function') hooks.afterSlotCheck(operation, index);
      const result = atomicReplaceCustomIcon(
        operationSnapshot,
        operation.bytes,
        resourcesIdentity,
      );
      const written = result.written;
      if (written) {
        mutations.push({
          snapshot: snapshotByName.get(operation.name),
          expectedSnapshot: result.resultingSnapshot,
        });
      }
      reportFiles.push({ name: operation.name, path: destination, written, mode: operation.mode });
    }
  } catch (exc) {
    const rollbackErrors = exc && exc.code === 'INCIPIT_CUSTOM_ICON_ROLLBACK_FAILED'
      ? [`current slot: ${exc.message}`]
      : [];
    for (const mutation of mutations.reverse()) {
      try { restoreCustomIconSnapshot(mutation.snapshot, mutation.expectedSnapshot, resourcesIdentity); }
      catch (rollbackExc) { rollbackErrors.push(`${mutation.snapshot.name}: ${rollbackExc.message}`); }
    }
    if (rollbackErrors.length) {
      const rollbackError = new Error(
        `Custom icon apply failed and rollback was incomplete: ${rollbackErrors.join('; ')}`,
      );
      rollbackError.code = 'INCIPIT_CUSTOM_ICON_ROLLBACK_FAILED';
      rollbackError.cause = exc;
      throw rollbackError;
    }
    const error = new Error(`Custom icon apply failed and was rolled back: ${exc.message}`);
    error.code = 'INCIPIT_CUSTOM_ICON_APPLY_FAILED';
    error.cause = exc;
    throw error;
  }

  return {
    status: 'customized',
    sourcePath: validatedPlan.sourcePath,
    sourceType: validatedPlan.sourceType,
    sourceSha256: validatedPlan.sourceSha256,
    files: reportFiles,
    written: reportFiles.filter(file => file.written).length,
    total: reportFiles.length,
  };
}

function normalizeConfigLanguage(language) {
  return language === 'zh' ? 'zh' : 'en';
}

function buildIncipitConfigJSON(features, theme, language) {
  return JSON.stringify({
    features,
    theme: theme || {},
    language: normalizeConfigLanguage(language),
  });
}

function buildEnhancePreamble(features, theme, language) {
  // `theme` may be undefined for legacy callers that haven't been updated;
  // enhance.js reads `palette` defensively so missing fields fall back to
  // the dark default. Bundling theme into the same frozen config object
  // keeps a single read site in the webview.
  const json = buildIncipitConfigJSON(features, theme, language);
  return '// incipit user config (generated at apply; do not edit)\n' +
         `globalThis.__incipitConfig = Object.freeze(${json});\n\n`;
}

function buildHostStateBridgePreamble() {
  return [
    'globalThis.__incipitPublishHostState=function(session,reason){try{',
    'if(!session)return;',
    'var read=function(sig){try{return sig&&typeof sig==="object"&&"value"in sig?sig.value:void 0}catch(_){return void 0}};',
    'var contentOf=function(record){try{if(!record||typeof record!=="object")return null;if(record.message&&typeof record.message==="object"&&"content"in record.message)return record.message.content;if("content"in record)return record.content}catch(_){}return null};',
    'var unwrap=function(block){return block&&typeof block==="object"&&block.content&&typeof block.content==="object"&&typeof block.content.type==="string"?block.content:block};',
    'var blockPartial=function(block){try{return !!(block&&typeof block==="object"&&(block.partial===true||(block.content&&typeof block.content==="object"&&block.content.partial===true)))}catch(_){return false}};',
    'var recordPartial=function(record){var content=contentOf(record);if(!Array.isArray(content))return false;for(var i=0;i<content.length;i++)if(blockPartial(content[i]))return true;return false};',
    'var recordHasToolResult=function(record){var content=contentOf(record);if(!Array.isArray(content))return false;for(var i=0;i<content.length;i++){var block=unwrap(content[i]);if(block&&block.type==="tool_result")return true}return false};',
    'var hasPartialTail=function(list){if(!Array.isArray(list)||list.length===0)return false;var seen=0;for(var i=list.length-1;i>=0&&seen<12;i--){var m=list[i];if(!m||typeof m!=="object")continue;if(m.type==="assistant"){seen++;if(recordPartial(m))return true;continue}if(m.type==="user"){if(recordHasToolResult(m)){seen++;continue}break}seen++}return false};',
    'var messages=read(session.messages);',
    'var sessionId=read(session.sessionId)||null;',
    'var busy=read(session.busy)===true;',
    'var pendingInput=read(session.pendingInput)===true;',
    'var partialTail=hasPartialTail(messages);',
    'var cwd=read(session.cwd)||null;',
    'var summary=read(session.summary)||null;',
    'var next={source:"semantic-bridge",reason:reason||"signal",sessionId:sessionId,sessionID:sessionId,busy:busy,pendingInput:pendingInput,partialTail:partialTail,cwd:cwd,summary:summary,messagesVersion:Array.isArray(messages)?messages.length:0,updatedAt:Date.now()};',
    'var prev=globalThis.__incipitHostState;',
    'globalThis.__incipitHostState=next;',
    'if(!prev||prev.sessionId!==next.sessionId||prev.busy!==next.busy||prev.pendingInput!==next.pendingInput||prev.partialTail!==next.partialTail||prev.messagesVersion!==next.messagesVersion||prev.cwd!==next.cwd){',
    'try{window.dispatchEvent(new CustomEvent("incipit:hostState",{detail:next}))}catch(_){}',
    '}',
    '}catch(_){}};\n',
  ].join('');
}

function buildWebviewConfigPreamble(features, theme, language, installContracts = []) {
  // Unlike enhance.js, the host bundle can create Monaco diff editors before
  // our dynamic import has finished. Put the same config at the top of
  // webview/index.js so the patched `createDiffEditor({ theme: ... })` sees
  // the palette synchronously during first render. The Monaco theme helper is
  // also defined here because the `m$` Monaco editor namespace is local to the
  // host bundle; the patched `theme:` option passes it in lazily.
  const json = buildIncipitConfigJSON(features, theme, language);
  const diffThemes = JSON.stringify(MONACO_DIFF_THEMES);
  return '// incipit webview config (generated at apply; do not edit)\n' +
         `globalThis.__incipitConfig = Object.freeze(${json});\n` +
         buildInstallManifestPreamble(installContracts) +
         `globalThis.__incipitMonacoDiffThemes = Object.freeze(${diffThemes});\n` +
         '(function(){try{var raw=globalThis.acquireVsCodeApi;if(typeof raw==="function"&&!globalThis.__incipitGetVsCodeApi){var cached=null;globalThis.__incipitGetVsCodeApi=function(){if(cached)return cached;cached=raw();return cached;};globalThis.acquireVsCodeApi=function(){return globalThis.__incipitGetVsCodeApi();};}}catch(_){}})();\n' +
         buildHostStateBridgePreamble() +
         taskEventPreamble() +
         'globalThis.__incipitEnsureMonacoDiffTheme = function(monaco){try{if(!monaco||typeof monaco.defineTheme!=="function")return false;var ready=globalThis.__incipitMonacoDiffThemeNamespaces;if(!ready||typeof ready.has!=="function"||typeof ready.add!=="function"){ready=new WeakSet();globalThis.__incipitMonacoDiffThemeNamespaces=ready;}if(ready.has(monaco))return true;var themes=globalThis.__incipitMonacoDiffThemes||{};for(var name in themes)if(Object.prototype.hasOwnProperty.call(themes,name))monaco.defineTheme(name,themes[name]);ready.add(monaco);if(typeof document!=="undefined"&&document.fonts&&document.fonts.ready){document.fonts.ready.then(function(){try{if(monaco&&typeof monaco.remeasureFonts==="function")monaco.remeasureFonts();}catch(_){}});}return true;}catch(e){try{console.warn("[incipit] Monaco diff theme setup failed",e);}catch(_){}return false;}};\n' +
         `globalThis.__incipitPickMonacoDiffTheme = function(monaco){var palette=globalThis.__incipitConfig&&globalThis.__incipitConfig.theme&&globalThis.__incipitConfig.theme.palette;var light=palette==="warm-white";var picked=light?"${MONACO_DIFF_LIGHT_THEME}":palette==="ink-black"?"${MONACO_DIFF_INK_THEME}":"${MONACO_DIFF_DARK_THEME}";var ok=globalThis.__incipitEnsureMonacoDiffTheme&&globalThis.__incipitEnsureMonacoDiffTheme(monaco);return ok?picked:(light?"vs":"vs-dark");};\n\n`;
}

function buildThemeOverrideBlock(theme) {
  const rawBody = theme.bodyFontFamily && theme.bodyFontFamily.css;
  const rawCode = theme.codeFontFamily && theme.codeFontFamily.css;
  const bodyFont = sanitizeFontFamilyValue(rawBody)
    || "'ReadingHei', 'IBM Plex Serif', 'Noto Sans SC', 'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif";
  const codeFont = sanitizeFontFamilyValue(rawCode)
    || "'Rec Mono Linear', 'Noto Sans SC', 'Microsoft YaHei UI', 'Microsoft YaHei', Consolas, Monaco, 'Courier New', monospace";
  // Emphasis (bold/heading) + warm-white bodyBold face follow the body
  // preset so a gothic body never gets kai bold runs. Only emitted for
  // presets that carry a face (config's BODY_FONT_FACE_BY_KEY); for a
  // custom body font these stay unset and theme.css's static `Emphasis`
  // / `PaperReading` defaults hold, matching pre-preset behaviour.
  const emphasisFont = sanitizeFontFamilyValue(
    theme.bodyFontFamily && theme.bodyFontFamily.emphasisCss);
  const paperFace = sanitizeFontFamilyValue(
    theme.bodyFontFamily && theme.bodyFontFamily.paperFace);
  return '\n\n/* incipit user theme overrides (generated at apply; do not edit) */\n' +
         ':root {\n' +
         `  --incipit-body-size: ${theme.bodyFontSize}px;\n` +
         `  --incipit-body-font: ${bodyFont};\n` +
         (emphasisFont ? `  --incipit-emphasis-font: ${emphasisFont};\n` : '') +
         (paperFace ? `  --incipit-paper-reading-font: ${paperFace};\n` : '') +
         `  --incipit-code-font: ${codeFont};\n` +
         `  --incipit-conversation-column-width: ${theme.conversationWidth}px;\n` +
         '}\n';
}

// Recursively list all files relative to `root`.
function walkFiles(root) {
  const out = [];
  function walk(dir, rel) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) walk(full, r);
      else if (e.isFile()) out.push(r);
    }
  }
  walk(root, '');
  return out;
}

function syncAssetTree(sourceRoot, targetRoot, excludedFiles = new Set()) {
  if (!fs.existsSync(sourceRoot)) {
    throw new Error(`未找到内置资源目录:${sourceRoot}`);
  }
  const excluded = excludedFiles || new Set();
  const rels = walkFiles(sourceRoot)
    .filter(rel => !excluded.has(rel.split(path.sep).join('/')));
  const wanted = new Set(rels.map(rel => rel.split(path.sep).join('/')));
  let written = 0;
  for (const rel of rels) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(targetRoot, rel);
    if (copyIfChanged(src, dst)) written++;
  }
  // Prune any file under `targetRoot` that is no longer in the source set.
  // This is how we cleanly remove bundle files that past versions shipped
  // but the current release does not (e.g. `tex-svg-full.js` after we
  // switched to `tex-chtml-full.js`).
  if (fs.existsSync(targetRoot)) {
    const existing = walkFiles(targetRoot);
    for (const rel of existing) {
      const key = rel.split(path.sep).join('/');
      if (!wanted.has(key)) {
        try { fs.unlinkSync(path.join(targetRoot, rel)); } catch { /* best-effort */ }
      }
    }
    pruneEmptyDirs(targetRoot);
  }
  return [written, rels.length];
}

function pruneEmptyDirs(root) {
  if (!fs.existsSync(root)) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const child = path.join(root, entry.name);
      pruneEmptyDirs(child);
      try {
        if (fs.readdirSync(child).length === 0) fs.rmdirSync(child);
      } catch { /* best-effort */ }
    }
  }
}

// ============================================================
// system font installation
// ============================================================

// Left-pad status labels to a shared width. Treat common CJK glyphs as double width.
function padLabel(label, width = 16) {
  let w = 0;
  for (const ch of label) {
    // Count BMP CJK blocks and common full-width punctuation as double width.
    const c = ch.codePointAt(0);
    if (
      (c >= 0x1100 && c <= 0x115F) ||
      (c >= 0x2E80 && c <= 0x9FFF) ||
      (c >= 0xAC00 && c <= 0xD7A3) ||
      (c >= 0xF900 && c <= 0xFAFF) ||
      (c >= 0xFE30 && c <= 0xFE4F) ||
      (c >= 0xFF00 && c <= 0xFF60) ||
      (c >= 0xFFE0 && c <= 0xFFE6)
    ) w += 2;
    else w += 1;
  }
  if (w >= width) return label;
  return label + ' '.repeat(width - w);
}

function installSerifSystemFonts(resourceRoot) {
  const fontDir = userFontDir();
  try {
    fs.mkdirSync(fontDir, { recursive: true });
  } catch (_) {
    return 0;
  }

  let written = 0;
  const installedPaths = [];
  for (const [fileName, subdir, displayName] of SYSTEM_FONT_FILES) {
    const src = path.join(resourceRoot, 'data', 'system-fonts', subdir, fileName);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(fontDir, fileName);
    const srcBytes = fs.readFileSync(src);
    let same = false;
    if (fs.existsSync(dst)) {
      try {
        same = fs.readFileSync(dst).equals(srcBytes);
      } catch (_) {}
    }
    if (!same) {
      fs.writeFileSync(dst, srcBytes);
      written++;
    }
    installedPaths.push([displayName, dst]);

    // Register fonts under `HKCU\...\Fonts` so admin rights are not required.
    if (process.platform === 'win32') {
      try {
        cp.execFileSync(
          'reg',
          [
            'add',
            'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
            '/v', displayName,
            '/t', 'REG_SZ',
            '/d', dst,
            '/f',
          ],
          { stdio: 'ignore' },
        );
      } catch (_) {}
    }
  }

  // Refresh the Linux font cache when `fc-cache` is available.
  if (process.platform === 'linux' && written > 0) {
    try {
      cp.execFileSync('fc-cache', ['-f', fontDir], { stdio: 'ignore' });
    } catch (_) {
      // Missing `fc-cache` is acceptable. Most desktop environments will
      // rescan `~/.local/share/fonts/` later.
    }
  }

  // macOS does not require an explicit refresh.

  return written;
}

// ============================================================
// companion extension installation
// ============================================================

// VS Code only discovers an extension from a version-suffixed folder name
// under the extensions directory (`publisher.name-x.y.z`), so each apply
// re-reads the companion's own `package.json` for its current version and
// (re)syncs that exact folder, then removes any other-version copies so a
// stale build never shadows or duplicates the current one.
function companionExtensionsDir(target) {
  return path.dirname(target.extensionDir);
}

function companionExtensionVersion(resourceRoot) {
  const pkgPath = path.join(resourceRoot, COMPANION_EXTENSION_SOURCE_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!pkg.version) {
    throw new Error(`未找到 companion 扩展版本号:${pkgPath}`);
  }
  return pkg.version;
}

function installCompanionExtension(resourceRoot, target) {
  const sourceDir = path.join(resourceRoot, COMPANION_EXTENSION_SOURCE_DIR);
  const version = companionExtensionVersion(resourceRoot);
  const dirName = `${COMPANION_EXTENSION_PREFIX}${version}`;
  const extensionsDir = companionExtensionsDir(target);
  const targetDir = path.join(extensionsDir, dirName);
  const [written, total] = syncAssetTree(sourceDir, targetDir);

  let staleRemoved = 0;
  if (fs.existsSync(extensionsDir)) {
    for (const entry of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === dirName) continue;
      if (!entry.name.startsWith(COMPANION_EXTENSION_PREFIX)) continue;
      fs.rmSync(path.join(extensionsDir, entry.name), { recursive: true, force: true });
      staleRemoved++;
    }
  }

  return { name: dirName, path: targetDir, version, written, total, staleRemoved };
}

function removeCompanionExtensions(target) {
  const extensionsDir = companionExtensionsDir(target);
  let removed = 0;
  if (fs.existsSync(extensionsDir)) {
    for (const entry of fs.readdirSync(extensionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!entry.name.startsWith(COMPANION_EXTENSION_PREFIX)) continue;
      fs.rmSync(path.join(extensionsDir, entry.name), { recursive: true, force: true });
      removed++;
    }
  }
  return { removed };
}

// ============================================================
// `extension.js` / `webview/index.js` patching
// ============================================================

function requirePatchContract(ok, label, detail = '') {
  if (ok) return;
  const suffix = detail ? ` (${detail})` : '';
  throw new Error(`Claude Code 扩展补丁契约失败: ${label}${suffix}`);
}

function requireHighRiskContract(contract, label) {
  if (!contract || contract.status === 'patched' || contract.status === 'preExisting' || contract.status === 'upstreamSafe') {
    return;
  }
  const reason = contract.contractReason || contract.anchorReason || contract.status || 'unknown';
  throw new Error(`Claude Code 扩展高风险接触面契约失败: ${label} (${reason})`);
}

function pushInstallContract(contracts, name, line, detail = null) {
  if (!Array.isArray(contracts)) return line;
  const extra = detail && typeof detail === 'object' ? detail : {};
  const payload = {
    name,
    line,
  };
  if (Object.keys(extra).length) payload.detail = extra;
  contracts.push(patchContract(payload));
  return line;
}

function installContractFromAssessment(name, line, assessment) {
  return patchContract({
    name,
    line,
    status: assessment.status,
    priority: assessment.priority || 'normal',
    anchorReason: assessment.anchorReason,
    contractReason: assessment.contractReason,
    fingerprint: assessment.fingerprint,
    detail: assessment.detail || null,
  });
}

function buildWorkbenchOverlayInstallContract(overlayPreflight, overlayRequested) {
  const preflight = overlayPreflight || { status: overlayRequested ? 'unknown' : 'off' };
  const requested = overlayRequested === true;
  const degraded = requested && preflight.status === 'degraded';
  const status = !requested ? 'preExisting' : (degraded ? 'degraded' : 'patched');
  return patchContract({
    name: 'install.workbenchOverlay',
    status,
    priority: 'low',
    anchorReason: !requested
      ? 'overlay-not-requested'
      : (degraded ? (preflight.reason || 'workbench-preflight-miss') : 'workbench-preflight-ok'),
    contractReason: !requested
      ? 'overlay-disabled-no-workbench-patch'
      : (degraded ? 'overlay-skipped-apply-continues' : 'overlay-preflight-allows-apply'),
    fingerprint: {
      requested,
      preflightStatus: preflight.status || 'unknown',
      reason: preflight.reason || null,
      candidateCount: Array.isArray(preflight.candidates) ? preflight.candidates.length : 0,
    },
    detail: preflight.message ? { message: preflight.message } : null,
  });
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function shortSha(sha) {
  return String(sha || '').slice(0, 16);
}

function testRegexOnce(regex, text) {
  regex.lastIndex = 0;
  const ok = regex.test(text);
  regex.lastIndex = 0;
  return ok;
}

function escapeRegExpLiteral(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CSP_TOKEN_PATTERN = /\$\{[^}]+\}|'[^']*'|[^\s"'`;<>]+/g;

function cspDirectivePattern(directive) {
  return new RegExp(
    `${escapeRegExpLiteral(directive)}(?:\\s+(?:\\$\\{[^}]+\\}|'[^']*'|[^\\s"'\\\`;<>]+))+`,
    'g',
  );
}

function isChatCspDirective(content, index, directive, tokens) {
  // The chat page builds style and font directives from the webview origin.
  // Auxiliary pages also interpolate nonces, including in their style-src.
  if (directive !== 'script-src') {
    return tokens.some(token => /^\$\{[\w$]+\.cspSource\}$/.test(token));
  }
  // Only the chat meta tag interpolates entire directives (e.g. ${style};).
  // A nonce by itself also occurs in the auxiliary page's inline policy.
  if (!tokens.some(token => /^'nonce-\$\{[^}]+\}'$/.test(token))) return false;
  const start = content.lastIndexOf('<', index);
  const end = content.indexOf('>', index);
  if (start < 0 || end < 0) return false;
  const tag = content.slice(start, end);
  return /^<meta\s[^<>]*\bhttp-equiv="Content-Security-Policy"/i.test(tag) &&
    /;\s*\$\{[\w$]+\}\s*;/.test(tag);
}

function cspDirectiveCandidates(content, directive) {
  const pattern = cspDirectivePattern(directive);
  const matches = [];
  let match;
  while ((match = pattern.exec(content))) {
    const segment = match[0];
    const tokens = segment.match(CSP_TOKEN_PATTERN) || [];
    if (!isChatCspDirective(content, match.index, directive, tokens)) continue;
    matches.push({
      index: match.index,
      text: segment,
      tokens,
    });
  }
  return matches;
}

function cspDirectiveHasTokens(content, directive, requiredTokens) {
  return cspDirectiveCandidates(content, directive).some(candidate =>
    requiredTokens.every(token => candidate.tokens.includes(token)),
  );
}

function assessCspDirectiveContact(content, directive, requiredTokens) {
  const candidates = cspDirectiveCandidates(content, directive);
  const patchedCandidates = candidates.filter(candidate =>
    requiredTokens.every(token => candidate.tokens.includes(token)));
  const status = candidates.length === 1 && patchedCandidates.length === 1 ? 'patched' : 'failed';
  let anchorReason;
  if (candidates.length === 0) anchorReason = 'dynamic-csp-directive-miss';
  else if (candidates.length > 1) anchorReason = 'ambiguous-dynamic-csp-directive';
  else if (patchedCandidates.length === 1) anchorReason = 'dynamic-csp-directive';
  else anchorReason = 'dynamic-csp-directive-contract-miss';
  return {
    status,
    priority: 'high',
    anchorReason,
    contractReason: status === 'patched' ? 'required-csp-tokens-present' : 'required-csp-tokens-missing',
    fingerprint: {
      directive,
      candidateCount: candidates.length,
      patchedCandidateCount: patchedCandidates.length,
      requiredTokens: requiredTokens.join(' '),
    },
  };
}

function patchCspDirective(content, { directive, requiredTokens, label }) {
  const candidates = cspDirectiveCandidates(content, directive);
  if (candidates.length !== 1) {
    const assessment = assessCspDirectiveContact(content, directive, requiredTokens);
    requireHighRiskContract(
      installContractFromAssessment(`install.extensionCsp.${directive}`, '', assessment),
      label,
    );
    throw new Error(`Claude Code 扩展结构已变化,未找到唯一的 ${label} 动态 CSP directive。`);
  }
  const candidate = candidates[0];
  const missing = requiredTokens.filter(token => !candidate.tokens.includes(token));
  if (!missing.length) {
    return [
      content,
      `${padLabel(label)}: 已存在`,
      assessCspDirectiveContact(content, directive, requiredTokens),
    ];
  }
  const updated = content.slice(0, candidate.index) +
    candidate.text + missing.map(token => ` ${token}`).join('') +
    content.slice(candidate.index + candidate.text.length);
  const assessment = assessCspDirectiveContact(updated, directive, requiredTokens);
  requireHighRiskContract(
    installContractFromAssessment(`install.extensionCsp.${directive}`, '', assessment),
    label,
  );
  return [updated, `${padLabel(label)}: 已写入`, assessment];
}

function badgeCommAttachCandidates(content) {
  // Identify the comm by its constructor-owned state, not by the distance to
  // the surface manager's message listener (which moved past 70 KB in 2.1.278).
  const classStarts = [...content.matchAll(/\bclass(?:\s+[\w$]+)?(?:\s+extends\s+[\w$.]+)?\s*\{/g)]
    .map(match => match.index);
  const candidates = [];
  const pattern = /this\s*\.\s*webview\s*=\s*([A-Za-z_$][\w$]*)\s*;/g;
  let match;
  while ((match = pattern.exec(content))) {
    const insertIndex = match.index + match[0].length;
    const start = classStarts.filter(index => index < match.index).pop();
    const parsed = start === undefined ? null : parseHostExpression(content, start);
    const owner = parsed?.type === 'SequenceExpression' ? parsed.expressions[0] : parsed;
    const methods = owner?.type === 'ClassExpression' ? owner.body.body : [];
    const constructor = methods.find(node => node.kind === 'constructor')?.value;
    const assignments = new Map();
    const events = new Set();
    let hasSuper = false;
    if (constructor?.start < match.index && constructor.end > insertIndex) {
      for (const statement of constructor.body.body) {
        if (statement.type !== 'ExpressionStatement') continue;
        const expressions = statement.expression.type === 'SequenceExpression' ?
          statement.expression.expressions : [statement.expression];
        for (const expression of expressions) {
          if (expression.type === 'CallExpression' && expression.callee.type === 'Super') hasSuper = true;
          if (expression.type === 'AssignmentExpression' && expression.operator === '=' &&
              expression.left.type === 'MemberExpression' && expression.left.object.type === 'ThisExpression') {
            assignments.set(propertyName(expression.left), expression);
          }
        }
      }
      const selectionRelay = methods.find(node =>
        node.type === 'PropertyDefinition' && !node.static && propertyName(node) === 'selectionRelay',
      );
      for (const source of [constructor.body, selectionRelay?.value]) {
        visitSyntax(source, node => {
          if (node.type === 'Property' && propertyName(node) === 'type' && node.value.type === 'Literal') {
            events.add(node.value.value);
          }
        });
      }
    }
    const webview = assignments.get('webview');
    const semantic = hasSuper && webview?.start === match.index &&
      methods.some(node => !node.static && node.kind === 'method' && propertyName(node) === 'fromClient') &&
      methods.some(node => !node.static && node.kind === 'method' && propertyName(node) === 'shutdown') && [
      'context', 'cwd', 'settings', 'getCurrentSelection', 'isVisible', 'makeVisible',
    ].every(name => assignments.has(name)) && events.has('selection_changed');
    const patched = content.slice(insertIndex, insertIndex + BADGE_COMM_ATTACH_LITERAL.length) ===
      BADGE_COMM_ATTACH_LITERAL;
    candidates.push({
      index: match.index,
      insertIndex,
      webviewVar: match[1],
      semantic,
      patched,
    });
  }
  return candidates;
}

function assessBadgeCommAttachContact(content) {
  const candidates = badgeCommAttachCandidates(content);
  const semantic = candidates.filter(candidate => candidate.semantic);
  const patched = semantic.filter(candidate => candidate.patched);
  const status = semantic.length === 1 && patched.length === 1 ? 'patched' : 'failed';
  let anchorReason;
  if (!semantic.length) anchorReason = 'comm-webview-anchor-miss';
  else if (semantic.length > 1) anchorReason = 'ambiguous-comm-webview-anchor';
  else if (patched.length === 1) anchorReason = 'comm-webview-semantic-anchor';
  else anchorReason = 'comm-webview-contract-miss';
  return {
    status,
    priority: 'high',
    anchorReason,
    contractReason: status === 'patched' ? 'host-badge-comm-attached' : 'host-badge-comm-missing',
    fingerprint: {
      webviewAssignmentCount: candidates.length,
      semanticCandidateCount: semantic.length,
      patchedSemanticCount: patched.length,
    },
  };
}

function badgeCommAttachIsPatched(content) {
  return assessBadgeCommAttachContact(content).status === 'patched';
}

function patchBadgeCommAttach(content) {
  const assessmentBefore = assessBadgeCommAttachContact(content);
  if (assessmentBefore.status === 'patched') {
    return [content, `${padLabel('徽章注入(comm)')}: 已存在`, assessmentBefore];
  }
  const candidates = badgeCommAttachCandidates(content).filter(candidate => candidate.semantic);
  if (candidates.length !== 1) {
    requireHighRiskContract(
      installContractFromAssessment('install.hostBadgeCommAttach', '', assessmentBefore),
      '徽章注入(comm)',
    );
    throw new Error(`Claude Code 扩展结构已变化,未找到唯一的 徽章注入(comm) 通信对象。`);
  }
  const candidate = candidates[0];
  const updated = content.slice(0, candidate.insertIndex) +
    BADGE_COMM_ATTACH_LITERAL +
    content.slice(candidate.insertIndex);
  const assessment = assessBadgeCommAttachContact(updated);
  requireHighRiskContract(
    installContractFromAssessment('install.hostBadgeCommAttach', '', assessment),
    '徽章注入(comm)',
  );
  return [updated, `${padLabel('徽章注入(comm)')}: 已写入`, assessment];
}

function assessPrivateMessageGuardContact(content) {
  const listeners = privateMessageListeners(content);
  const guardedMessages = listeners.filter(listener => listener.patched).length;
  const unguardedMessages = listeners.length - guardedMessages;
  const status = guardedMessages > 0 && unguardedMessages === 0 ? 'patched' : 'failed';
  let anchorReason;
  if (guardedMessages > 0 && unguardedMessages === 0) anchorReason = 'fromClient-message-guard';
  else if (unguardedMessages > 0) anchorReason = 'unguarded-fromClient-message-dispatch';
  else anchorReason = 'fromClient-message-dispatch-miss';
  return {
    status,
    priority: 'high',
    anchorReason,
    contractReason: status === 'patched' ? 'incipit-private-messages-filtered' : 'incipit-private-messages-unfiltered',
    fingerprint: {
      guardedMessages,
      unguardedMessages,
    },
  };
}

function hostRouteLooksAlreadyPatched(extensionText, webviewText) {
  const extensionPatched = (
    cspDirectiveHasTokens(extensionText, 'style-src', [CDN_HOST]) ||
    cspDirectiveHasTokens(extensionText, 'script-src', [CDN_HOST]) ||
    cspDirectiveHasTokens(extensionText, 'font-src', [CDN_HOST, 'data:']) ||
    badgeCommAttachIsPatched(extensionText) ||
    assessPrivateMessageGuardContact(extensionText).status === 'patched'
  );
  const webviewPatched = (
    testRegexOnce(WEBVIEW_CONFIG_RE, webviewText) ||
    testRegexOnce(INSTALL_MANIFEST_RE, webviewText) ||
    testRegexOnce(DYNAMIC_IMPORT_RE, webviewText) ||
    testRegexOnce(STREAM_UNHANDLED_CASE_PATCHED_RE, webviewText) ||
    testRegexOnce(HOST_STATE_BRIDGE_PATCHED_RE, webviewText)
  );
  return extensionPatched || webviewPatched;
}

function previousHostRouteContract(webviewText, version) {
  const match = String(webviewText || '').match(
    /globalThis\.__incipitInstallManifest = Object\.freeze\((\{[^\r\n]*\})\);/,
  );
  if (!match) return null;
  let manifest;
  try { manifest = JSON.parse(match[1]); }
  catch (_) { return null; }
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.entries)) return null;
  const entry = manifest.entries.find(candidate =>
    candidate && candidate.name === 'install.hostRoute'
  );
  if (!entry || entry.schemaVersion !== 1 || entry.layer !== 'install' ||
      entry.priority !== 'normal' || entry.contractReason !== 'semantic-contracts-required' ||
      !['patched', 'degraded', 'preExisting'].includes(entry.status) ||
      !entry.fingerprint || String(entry.fingerprint.version || '') !== version) {
    return null;
  }
  return patchContract(entry);
}

function buildHostRouteContract(target, extensionText, webviewText, officialManifest) {
  const version = String(target && target.version || 'unknown');
  const extensionSha256 = sha256Text(extensionText);
  const webviewSha256 = sha256Text(webviewText);
  const route = HOST_CONTACT_ROUTE_CATALOG.find(item =>
    item.version === version &&
    item.extensionSha256 === extensionSha256 &&
    item.webviewSha256 === webviewSha256
  );
  const alreadyPatched = !route && hostRouteLooksAlreadyPatched(extensionText, webviewText);
  // A repeated apply sees incipit-patched bytes, not the official bytes that
  // established provenance. Reuse the validated first-apply route entry so
  // the generated install manifest remains byte-stable and retains the real
  // official fingerprint instead of replacing it with process-state text.
  const previousRoute = alreadyPatched ? previousHostRouteContract(webviewText, version) : null;
  if (previousRoute) {
    // Older releases recorded valid official builds as unknown before their hashes were cataloged.
    if (previousRoute.status === 'degraded' && previousRoute.anchorReason === 'unknown-version-or-content' &&
        officialManifest?.claudeCodeVersion === version && Array.isArray(officialManifest.entries)) {
      const originalHash = name => officialManifest.entries.find(entry => entry.logicalName === name)?.sha256;
      const originalExtension = originalHash('extension.js');
      const originalWebview = originalHash('webview/index.js');
      if (previousRoute.fingerprint.extensionSha256 === shortSha(originalExtension) &&
          previousRoute.fingerprint.webviewSha256 === shortSha(originalWebview) &&
          HOST_CONTACT_ROUTE_CATALOG.some(item => item.version === version &&
            item.extensionSha256 === originalExtension && item.webviewSha256 === originalWebview)) {
        return patchContract({ ...previousRoute, status: 'patched', anchorReason: 'known-version-content',
          fingerprint: { ...previousRoute.fingerprint, knownRoutes: HOST_CONTACT_ROUTE_CATALOG.length } });
      }
    }
    return previousRoute;
  }
  return patchContract({
    name: 'install.hostRoute',
    status: route ? 'patched' : (alreadyPatched ? 'preExisting' : 'degraded'),
    priority: 'normal',
    anchorReason: route
      ? 'known-version-content'
      : (alreadyPatched ? 'already-patched-content' : 'unknown-version-or-content'),
    contractReason: 'semantic-contracts-required',
    fingerprint: {
      schema: HOST_CONTACT_ROUTE_SCHEMA,
      version,
      extensionSha256: shortSha(extensionSha256),
      webviewSha256: shortSha(webviewSha256),
      knownRoutes: HOST_CONTACT_ROUTE_CATALOG.length,
      alreadyPatched,
    },
  });
}

function renderHostRouteStatus(contract) {
  const status = contract && contract.status;
  let text = 'ok';
  if (status === 'preExisting') text = '已存在';
  else if (status === 'degraded') text = '降级 (未知版本/内容指纹)';
  else if (status === 'failed') text = '失败';
  return `${padLabel('宿主版本路由')}: ${text}`;
}

function stripWebviewGeneratedPreamble(content) {
  return String(content || '')
    .replace(WEBVIEW_CONFIG_RE, '')
    .replace(INSTALL_MANIFEST_RE, '');
}

function literalCount(content, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    index = content.indexOf(needle, index);
    if (index < 0) return count;
    count++;
    index += needle.length;
  }
}

function findMatchingBrace(source, openIndex) {
  if (openIndex < 0 || source[openIndex] !== '{') return -1;
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractSwitchBody(content, switchIndex) {
  if (switchIndex < 0) return null;
  const open = content.indexOf('{', switchIndex);
  const close = findMatchingBrace(content, open);
  if (open < 0 || close < 0) return null;
  return content.slice(open + 1, close);
}

function regexMatches(regex, text) {
  regex.lastIndex = 0;
  const matches = [];
  let match;
  while ((match = regex.exec(text))) {
    matches.push(match);
  }
  regex.lastIndex = 0;
  return matches;
}

function sessionSendMethodCandidates(content) {
  const candidates = [];
  const pattern = /async send\([^)]*\)\{/g;
  let match;
  while ((match = pattern.exec(content))) {
    const open = content.indexOf('{', match.index);
    const close = findMatchingBrace(content, open);
    if (open < 0 || close < 0) continue;
    const bodyStart = open + 1;
    const body = content.slice(bodyStart, close);
    candidates.push({
      index: match.index,
      bodyStart,
      bodyEnd: close,
      signature: match[0],
      body,
      businessOk: body.includes('sendInput(') && body.includes('launchClaude'),
      selectionTokenPresent: /\bselection\b/.test(body),
      lastSentSelectionTokenPresent: body.includes('lastSentSelection'),
    });
  }
  return candidates;
}

function sessionSendBusinessCandidates(content) {
  return sessionSendMethodCandidates(content).filter(candidate => candidate.businessOk);
}

function implicitSelectionBranchMatches(body) {
  const unsafe = regexMatches(IMPLICIT_SELECTION_SEND_BRANCH_PATTERN, body)
    .map(match => ({ index: match.index, condition: match[1] }));
  const patched = regexMatches(IMPLICIT_SELECTION_SEND_PATCHED_BRANCH_RE, body);
  for (const match of regexMatches(IMPLICIT_SELECTION_SNAPSHOT_PATTERN, body)) {
    const condition = match[5];
    if (condition.startsWith('!1&&(') && condition.endsWith(')')) patched.push(match);
    else unsafe.push({ index: match.index + match[1].length, condition });
  }
  return { unsafe, patched };
}

function extractSessionSendBody(content) {
  const businessCandidates = sessionSendBusinessCandidates(content);
  if (businessCandidates.length === 1) return businessCandidates[0].body;
  const candidates = sessionSendMethodCandidates(content);
  if (candidates.length === 1) return candidates[0].body;
  return null;
}

function implicitSelectionSendLooksUpstreamSafe(content) {
  return assessImplicitSelectionSendContact(content).status === 'upstreamSafe';
}

function implicitSelectionSendIsDisabled(content) {
  const status = assessImplicitSelectionSendContact(content).status;
  return status === 'patched' || status === 'upstreamSafe';
}

function assessImplicitSelectionSendContact(content) {
  const candidates = sessionSendMethodCandidates(content);
  const businessCandidates = candidates.filter(candidate => candidate.businessOk);
  const unsafeBranches = [];
  const patchedBranches = [];
  for (const candidate of businessCandidates) {
    const branches = implicitSelectionBranchMatches(candidate.body);
    for (const branch of branches.unsafe) unsafeBranches.push({ candidate, branch });
    for (const branch of branches.patched) patchedBranches.push({ candidate, branch });
  }
  const singleBusiness = businessCandidates.length === 1;
  const body = singleBusiness ? businessCandidates[0].body : '';
  // "Upstream safe" means SessionState.send no longer consults the editor
  // selection at all. If the host merely reshapes the read
  // (`this.selection?.value`, aliasing, or a renamed guard), fail closed so we
  // do not silently restore implicit selected-text sends.
  const upstreamSafe = singleBusiness &&
    unsafeBranches.length === 0 &&
    patchedBranches.length === 0 &&
    !(/\bselection\b|lastSentSelection/.test(body));
  const patched = singleBusiness && patchedBranches.length === 1 && unsafeBranches.length === 0;
  let status = 'failed';
  if (patched) status = 'patched';
  else if (upstreamSafe) status = 'upstreamSafe';
  let anchorReason;
  if (!businessCandidates.length) anchorReason = 'session-send-business-fingerprint-miss';
  else if (businessCandidates.length > 1) anchorReason = 'ambiguous-session-send-business-fingerprint';
  else if (patched) anchorReason = 'session-send-selection-branch-patched';
  else if (unsafeBranches.length === 1) anchorReason = 'session-send-selection-branch';
  else if (unsafeBranches.length > 1) anchorReason = 'ambiguous-session-send-selection-branch';
  else if (upstreamSafe) anchorReason = 'upstream-session-send-without-selection-read';
  else anchorReason = 'session-send-selection-branch-miss';
  return {
    status,
    priority: 'high',
    anchorReason,
    contractReason: (patched || upstreamSafe)
      ? 'implicit-ide-selection-not-sent'
      : 'implicit-ide-selection-may-be-sent',
    fingerprint: {
      sendMethodCount: candidates.length,
      businessCandidateCount: businessCandidates.length,
      unsafeBranchCount: unsafeBranches.length,
      patchedBranchCount: patchedBranches.length,
      selectionTokenPresent: businessCandidates.some(candidate => candidate.selectionTokenPresent),
      lastSentSelectionTokenPresent: businessCandidates.some(candidate => candidate.lastSentSelectionTokenPresent),
    },
  };
}

function hasTopLevelDefaultCase(switchBody) {
  if (!switchBody) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < switchBody.length; i += 1) {
    const ch = switchBody[i];
    const next = switchBody[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = switchBody.indexOf('\n', i + 2);
      if (end < 0) return false;
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = switchBody.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && switchBody.startsWith('default:', i)) return true;
  }
  return false;
}

function switchHasCases(switchBody, cases) {
  return Boolean(switchBody) && cases.every(item => switchBody.includes(`case"${item}"`));
}

function streamSwitchesIgnoreUnknownCases(content) {
  const eventStart = content.indexOf('processStreamEvent(');
  const eventSwitch = eventStart < 0 ? -1 : content.indexOf('switch(', eventStart);
  const eventBody = extractSwitchBody(content, eventSwitch);
  const eventOk = switchHasCases(eventBody, [
    'message_start',
    'message_delta',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_stop',
  ]) && !hasTopLevelDefaultCase(eventBody);

  const deltaMatch = STREAM_DELTA_SWITCH_PATTERN.exec(content);
  STREAM_DELTA_SWITCH_PATTERN.lastIndex = 0;
  const deltaBody = deltaMatch ? extractSwitchBody(content, content.indexOf('switch(', deltaMatch.index)) : null;
  const deltaOk = switchHasCases(deltaBody, [
    'text_delta',
    'citations_delta',
    'input_json_delta',
    'thinking_delta',
    'signature_delta',
    'compaction_delta',
  ]) && !hasTopLevelDefaultCase(deltaBody);

  return eventOk && deltaOk;
}

function streamUnhandledCaseIsSafe(content) {
  if (STREAM_UNHANDLED_CASE_PATCHED_RE.test(content)) return true;
  const unsafeHelpers = content.match(STREAM_UNHANDLED_CASE_PATTERN) || [];
  if (unsafeHelpers.length > 0) return false;
  return streamSwitchesIgnoreUnknownCases(content);
}

function assessStreamUnhandledCaseContact(content) {
  const patched = STREAM_UNHANDLED_CASE_PATCHED_RE.test(content);
  const unsafeHelperCount = (content.match(STREAM_UNHANDLED_CASE_PATTERN) || []).length;
  const semanticSwitchSafe = streamSwitchesIgnoreUnknownCases(content);
  const contractSafe = streamUnhandledCaseIsSafe(content);
  let anchorReason;
  if (patched) anchorReason = 'patched-helper';
  else if (unsafeHelperCount === 1) anchorReason = 'throw-helper-anchor';
  else if (unsafeHelperCount === 0 && semanticSwitchSafe) anchorReason = 'upstream-safe-switch';
  else if (unsafeHelperCount === 0) anchorReason = 'stream-switch-shape-miss';
  else anchorReason = 'ambiguous-throw-helper';
  let status = 'failed';
  if (contractSafe) status = semanticSwitchSafe && !patched ? 'upstreamSafe' : 'patched';
  return {
    status,
    priority: 'high',
    anchorReason,
    contractReason: contractSafe ? 'unknown-stream-cases-tolerated' : 'unknown-stream-cases-throw',
    fingerprint: {
      unsafeHelperCount,
      semanticSwitchSafe,
      patched,
    },
  };
}

function hostStateBridgeBusinessFingerprint(content) {
  const tokens = [
    'loadFromServer',
    'launchClaude',
    'session_states_update',
    'dismissedSettingsErrorsKey',
    'isOffline',
  ];
  const hits = {};
  for (const token of tokens) hits[token] = content.includes(token);
  return hits;
}

function assessHostStateBridgeContact(content) {
  const fingerprint = hostStateBridgeBusinessFingerprint(content);
  const businessOk = Object.values(fingerprint).every(Boolean);
  const patched = HOST_STATE_BRIDGE_PATCHED_RE.test(content);
  const brokenCount = (content.match(HOST_STATE_BRIDGE_BROKEN_RE) || []).length;
  const secondaryAnchorCount = (content.match(HOST_STATE_BRIDGE_PATTERN) || []).length;
  let anchorReason;
  if (!businessOk) anchorReason = 'session-state-business-fingerprint-miss';
  else if (patched) anchorReason = 'patched-semantic-bridge';
  else if (brokenCount === 1) anchorReason = 'repairable-broken-bridge-anchor';
  else if (secondaryAnchorCount === 1) anchorReason = 'signal-subscription-anchor';
  else anchorReason = 'signal-subscription-anchor-miss';
  const contractOk = businessOk && patched;
  const degradedOk = businessOk && !patched;
  return {
    status: contractOk ? 'patched' : (degradedOk ? 'degraded' : 'failed'),
    priority: 'high',
    anchorReason,
    contractReason: contractOk
      ? 'semantic-bridge-publishes-host-state'
      : (degradedOk ? 'semantic-bridge-degraded-to-runtime-fallback' : 'semantic-bridge-contract-miss'),
    fingerprint: {
      ...fingerprint,
      brokenCount,
      secondaryAnchorCount,
      patched,
    },
  };
}

function hostStateBridgeSignalEffect(effectName) {
  return `${effectName}(()=>{globalThis.__incipitPublishHostState&&globalThis.__incipitPublishHostState(this,"signal")})`;
}

function patchExtensionJs(content) {
  let updated = content;
  const statusLines = [];
  const contracts = [];
  const record = (name, line, detail = null) =>
    pushInstallContract(contracts, name, line, detail);

  // Remove any legacy `<script src="enhance.js">` injection residue.
  const legacyCount = (updated.match(ENHANCE_SCRIPT_TAG_RE) || []).length;
  updated = updated.replace(ENHANCE_SCRIPT_TAG_RE, '');
  statusLines.push(
    legacyCount > 0
      ? `${padLabel('旧脚本注入清理')}: 已移除`
      : `${padLabel('旧脚本注入清理')}: 未发现`,
  );

  // Extend `style-src`, `script-src`, and `font-src` with `cdnjs`. Anchor to
  // the dynamic webview CSP directives (`${...}` cspSource/nonce), not to the
  // exact token order or the documentation/example CSP strings also present in
  // the bundle.
  let status;
  let assessment;
  [updated, status, assessment] = patchCspDirective(updated, {
    directive: 'style-src',
    requiredTokens: [CDN_HOST],
    label: 'style-src',
  });
  contracts.push(installContractFromAssessment('install.extensionCsp.style', status, assessment));
  statusLines.push(status);

  [updated, status, assessment] = patchCspDirective(updated, {
    directive: 'script-src',
    requiredTokens: [CDN_HOST],
    label: 'script-src',
  });
  contracts.push(installContractFromAssessment('install.extensionCsp.script', status, assessment));
  statusLines.push(status);

  [updated, status, assessment] = patchCspDirective(updated, {
    directive: 'font-src',
    requiredTokens: [CDN_HOST, 'data:'],
    label: 'font-src',
  });
  contracts.push(installContractFromAssessment('install.extensionCsp.font', status, assessment));
  statusLines.push(status);

  // Remove the legacy module-load diagnostic probe.
  updated = updated.replace(LEGACY_MODLOAD_RE, '');

  // Replace the cache badge IIFE on both injection paths.
  updated = updated.replace(BADGE_STRIP_VIEW_RE, '$1');
  updated = updated.replace(BADGE_STRIP_PANEL_RE, '$1');
  updated = updated.replace(BADGE_REQUIRE_VIEW_RE, '$1');
  updated = updated.replace(BADGE_REQUIRE_PANEL_RE, '$1');
  let statusBadge;
  let badgeAssessment;
  [updated, statusBadge, badgeAssessment] = patchBadgeCommAttach(updated);
  contracts.push(installContractFromAssessment('install.hostBadgeCommAttach', statusBadge, badgeAssessment));
  statusLines.push(statusBadge);

  const listeners = privateMessageListeners(updated);
  const pendingListeners = listeners.filter(listener => !listener.patched);
  const guardedMessages = listeners.length - pendingListeners.length;
  const unguardedMessages = pendingListeners.length;
  let privateMessageStatus;
  if (unguardedMessages > 0) {
    for (const { insertIndex, guard } of pendingListeners.sort((a, b) => b.insertIndex - a.insertIndex)) {
      updated = updated.slice(0, insertIndex) + guard + updated.slice(insertIndex);
    }
    privateMessageStatus = `${padLabel('私有消息过滤')}: 已写入 (${unguardedMessages})`;
  } else if (guardedMessages > 0) {
    privateMessageStatus = `${padLabel('私有消息过滤')}: 已存在 (${guardedMessages})`;
  } else {
    throw new Error(`Claude Code 扩展结构已变化,未找到 私有消息过滤 的可补丁位置。`);
  }
  const privateMessageAssessment = assessPrivateMessageGuardContact(updated);
  requireHighRiskContract(
    installContractFromAssessment('install.privateMessageGuard', privateMessageStatus, privateMessageAssessment),
    '私有消息过滤',
  );
  contracts.push(installContractFromAssessment('install.privateMessageGuard', privateMessageStatus, privateMessageAssessment));
  statusLines.push(privateMessageStatus);

  let statusAtMention;
  [updated, statusAtMention] = patchAtMentionCommand(updated);
  statusLines.push(record('install.atMentionCommand', statusAtMention));

  assertExtensionPatchContracts(updated);
  statusLines.push(record('install.extensionContract', `${padLabel('extension 契约')}: ok`));

  return [updated, statusLines, contracts];
}

// Render-blocking CSS at HTML-template level.
//
// Without this, theme.css is only injected after `enhance.js` finishes
// importing and runs `injectStyles()`. By that time the host has already
// painted with its own default theme, producing a 100 ms – 1.5 s flash
// of host-default styling on every webview open. Patching the HTML
// template adds head links that load in parallel with the host's
// own `index.css`, so the very first paint already wears incipit's
// colours.
//
// Anchor: the host template contains exactly one stylesheet link for
// `webview/index.css`, rendered as:
//   <link href="${X}" rel="stylesheet">
// where `X` is the minified variable that already points at the webview URI.
// We append our own links right after it and derive their hrefs from that
// captured expression. The important invariant is the HTML/resource shape,
// not the variable name: Claude Code 2.1.133 used `${H}`, while 2.1.138
// moved the visible link to `${L}` after splitting raw Uri and webview Uri.
//
// Strip-and-reinject pattern: a prior apply may have written one
// palette's links; if the user later switched palette and re-runs apply,
// we strip any prior `*.toString().replace(...)` link block back to the
// bare anchor before injecting the active palette's set. Idempotent
// when the active palette already matches.
function patchExtensionHtmlHead(content, theme) {
  const palette = normalizedPalette(theme);
  const wantWarmWhite = palette === 'warm-white';
  const wantInkBlack = palette === 'ink-black';

  // Match the host stylesheet anchor by shape, but capture its actual
  // minified href variable instead of assuming a stable name.
  const ANCHOR_RE = /<link href="\$\{([A-Za-z_$][\w$]*)\}" rel="stylesheet">/g;
  // Match anchor + 1..N of our own injected links. Current links carry stable
  // ids; older in-flight builds are still stripped by the `toString().replace`
  // marker so palette switching remains idempotent.
  const STRIP_RE =
    /(<link href="\$\{[A-Za-z_$][\w$]*\}" rel="stylesheet">)(?:<link [^>]*(?:claude-enhance-styles-link|incipit-warm-white-link|incipit-ink-black-link|\.toString\(\)\.replace\(\/index\\\.css)[^>]*>)+/g;
  // If the host stylesheet anchor drifts again, `HTML head 提速` should
  // degrade to runtime CSS injection instead of aborting the whole install.
  // Remove any old incipit head links by id/marker first so `enhance.js` can
  // safely append fresh links after the webview boots.
  const ORPHAN_INCIPIT_LINK_RE =
    /<link [^>]*(?:id="(?:claude-enhance-styles-link|incipit-warm-white-link|incipit-ink-black-link)"|\.toString\(\)\.replace\(\/index\\\.css[^>]*(?:theme\.css|warm-white-override\.css|ink-black-override\.css))[^>]*>/g;

  // The replace regexes anchor to end-of-string (with optional `?` /
  // `#`) so we only match the filename segment, never a parent path
  // that happens to contain the literal "index.css".
  // Reuse the same ids that `enhance.js > injectStyles()` checks. Without
  // these ids, the first-paint head links work, but enhance.js later appends a
  // duplicate copy of the same stylesheet, forcing an avoidable CSS parse /
  // cascade pass right in the boot window.
  function stylesheetLink(id, hrefVar, fileName) {
    return '<link id="' + id + '" href="${' +
      hrefVar + ".toString().replace(/index\\.css(?=$|[?#])/,'" +
      fileName + '\')}" rel="stylesheet">';
  }
  // NOTE — `modulepreload` was tried as a third hint to start fetching
  // enhance.js in parallel with index.js, but webview CSP is
  // `script-src 'nonce-${D}' https://cdnjs.cloudflare.com` (no 'self'),
  // so a `<link rel="modulepreload">` without a nonce is blocked by
  // CSP. Chromium then poisons the module cache for that URL, and the
  // subsequent dynamic `import('./enhance.js')` from inside index.js
  // also fails — enhance.js never runs, host_probe never sets
  // `data-incipit-*` attributes, and theme.css's selectors fail to
  // match, leaving the page looking like the host default. Do not
  // re-add modulepreload here unless we also write the per-request
  // nonce into the link tag (currently we have no clean way to thread
  // `${D}` into the patched fragment without more parser surgery).

  // Always strip-and-reinject. Using `content.includes(desired)` as
  // the "already" check was wrong because `desired` could be a prefix
  // of the actual patched block (e.g., a previous apply added an
  // extra link after `desired`); `includes` would return true and
  // the stale extra link would be left in place. Strip first, then
  // compare the stripped text to "what would be patched fresh" — if
  // they're equivalent we report 已存在 without writing.
  const stripped = content
    .replace(STRIP_RE, '$1')
    .replace(ORPHAN_INCIPIT_LINK_RE, '');
  const baseMatches = Array.from(stripped.matchAll(ANCHOR_RE));
  if (baseMatches.length !== 1) {
    const status = stripped === content ? '已跳过' : '已清理并跳过';
    return [
      stripped,
      `${padLabel('HTML head 提速')}: ${status} (anchor ${baseMatches.length}; runtime CSS fallback)`,
    ];
  }

  const anchor = baseMatches[0][0];
  const hrefVar = baseMatches[0][1];
  const themeLink = stylesheetLink('claude-enhance-styles-link', hrefVar, 'theme.css');
  const wwLink = wantWarmWhite
    ? stylesheetLink('incipit-warm-white-link', hrefVar, 'warm-white-override.css')
    : '';
  const inkLink = wantInkBlack
    ? stylesheetLink('incipit-ink-black-link', hrefVar, 'ink-black-override.css')
    : '';
  const desired = anchor + themeLink + wwLink + inkLink;

  const updated = stripped.replace(anchor, desired);
  if (updated === content) {
    return [content, `${padLabel('HTML head 提速')}: 已存在 (${palette})`];
  }
  return [updated, `${padLabel('HTML head 提速')}: 已写入 (${palette})`];
}

function patchMarkdownChildren(content) {
  const stripped = content.replace(
    MARKDOWN_LEGACY_CHILDREN_RE,
    '$1=$.children||""',
  );
  if (MARKDOWN_ASSIGN_PATCHED_RE.test(stripped)) {
    return [stripped, `${padLabel('markdown 预处理')}: 已存在`];
  }
  const matches = stripped.match(MARKDOWN_ASSIGN_PATTERN) || [];
  if (matches.length !== 1) {
    return [stripped, `${padLabel('markdown 预处理')}: 降级 (未找到源码 handoff; markdown 原样)`];
  }
  return [
    stripped.replace(
      MARKDOWN_ASSIGN_PATTERN,
      'if(typeof $1==="string"){if(window.__CLAUDE_ENHANCE_PREPROCESS_MARKDOWN__)$1=window.__CLAUDE_ENHANCE_PREPROCESS_MARKDOWN__($1);$2.value=$1;}else $3("Unexpected value `"+$1+"` for `children` prop, expected `string`")',
    ),
    `${padLabel('markdown 预处理')}: 已写入`,
  ];
}

// The host has shipped this semantic component through two compiler families:
// React.createElement through 2.1.185 and the automatic JSX runtime from
// 2.1.195. Locate the component by its public prop contract, then keep every
// rewrite inside its balanced function body so adjacent minified code never
// becomes part of the anchor.
function markdownCodeComponentCandidates(content) {
  const signatures = regexMatches(MARKDOWN_CODE_COMPONENT_SIGNATURE_PATTERN, content);
  // 2.1.330 registers a selector. Its false branch is the plain code renderer.
  const registrations = regexMatches(/[{,]code:([A-Za-z_$][\w$]*)\([A-Za-z_$][\w$]*\),img:/g, content);
  if (registrations.length) {
    if (registrations.length !== 1 || signatures.length) return [];
    const identifier = '([A-Za-z_$][\\w$]*)';
    const selector = escapeRegExpLiteral(registrations[0][1]);
    const selectors = regexMatches(new RegExp(
      `\\bfunction ${selector}\\(${identifier}\\)\\{return \\1\\?${identifier}:${identifier}\\}`,
      'g',
    ), content);
    if (selectors.length !== 1 || selectors[0][2] === selectors[0][3]) return [];
    const fallback = escapeRegExpLiteral(selectors[0][3]);
    const declarations = regexMatches(new RegExp(
      `\\bfunction ${fallback}\\(\\{children:${identifier},className:${identifier}\\}\\)\\{`,
      'g',
    ), content);
    if (declarations.length !== 1) return [];
    signatures.push(declarations[0]);
  }
  return signatures.map(match => {
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = findMatchingBrace(content, openIndex);
    return {
      start: match.index,
      openIndex,
      closeIndex,
      bodyStart: openIndex + 1,
      signature: match[0],
      namedFallback: registrations.length === 1,
      childrenVar: match[1],
      classNameVar: match[2],
      body: closeIndex >= 0 ? content.slice(openIndex + 1, closeIndex) : null,
      text: closeIndex >= 0 ? content.slice(match.index, closeIndex + 1) : null,
    };
  });
}

function rawMarkdownCodeComponentPrefix(component) {
  if (!component || component.body == null) return null;
  const classic = component.body.match(
    /^if\(([A-Za-z_$][\w$]*)\)return ([A-Za-z_$][\w$]*)\.default\.createElement\("code",\{className:([A-Za-z_$][\w$]*)\},([A-Za-z_$][\w$]*)\);let ([A-Za-z_$][\w$]*)=String\(([A-Za-z_$][\w$]*)\);/,
  );
  if (
    classic &&
    classic[1] === component.classNameVar &&
    classic[3] === component.classNameVar &&
    classic[4] === component.childrenVar &&
    classic[6] === component.childrenVar
  ) {
    return {
      family: 'classic',
      rendererVar: classic[2],
      codeVar: classic[5],
      length: classic[0].length,
    };
  }

  const automaticJsx = component.body.match(
    /^if\(([A-Za-z_$][\w$]*)\)return ([A-Za-z_$][\w$]*)\("code",\{className:([A-Za-z_$][\w$]*),children:([A-Za-z_$][\w$]*)\}\);let ([A-Za-z_$][\w$]*)=String\(([A-Za-z_$][\w$]*)\);/,
  );
  if (
    automaticJsx &&
    automaticJsx[1] === component.classNameVar &&
    automaticJsx[3] === component.classNameVar &&
    automaticJsx[4] === component.childrenVar &&
    automaticJsx[6] === component.childrenVar
  ) {
    return {
      family: 'automatic-jsx',
      rendererVar: automaticJsx[2],
      codeVar: automaticJsx[5],
      length: automaticJsx[0].length,
    };
  }
  return null;
}

function markdownCodeComponentBodyIsPatched(component) {
  if (!component || component.body == null) return false;
  const guard = component.namedFallback ? `if(typeof ${component.childrenVar}==="string"){` : '';
  if (!component.body.startsWith(guard)) return false;
  const declaration = component.body.slice(guard.length).match(
    /^let ([A-Za-z_$][\w$]*)=String\(([A-Za-z_$][\w$]*)\),__incipitHtml;/,
  );
  if (!declaration || declaration[2] !== component.childrenVar) return false;
  const codeVar = declaration[1];
  return (
    literalCount(component.body, MARKDOWN_CODE_HIGHLIGHT_CALL) === 2 &&
    component.body.includes(`${MARKDOWN_CODE_HIGHLIGHT_CALL}${codeVar},${component.classNameVar});`) &&
    component.body.includes(`${MARKDOWN_CODE_HIGHLIGHT_CALL}${codeVar},"");`) &&
    component.body.includes(`${codeVar}.indexOf("\\n")!==-1`) &&
    component.body.includes(`className:${component.classNameVar}+" hljs"`) &&
    component.body.includes('className:"hljs"') &&
    component.body.includes('dangerouslySetInnerHTML:{__html:__incipitHtml}')
  );
}

function renderTimeMarkdownCodeIsPatched(content) {
  const components = markdownCodeComponentCandidates(content);
  return components.length === 1 && markdownCodeComponentBodyIsPatched(components[0]);
}

function markdownCodeComponentReplacement(component, shape) {
  const {
    childrenVar,
    classNameVar,
    signature,
  } = component;
  const {
    codeVar,
    family,
    rendererVar,
  } = shape;
  const highlightedWithClass = family === 'classic'
    ? `${rendererVar}.default.createElement("code",{className:${classNameVar}+" hljs",dangerouslySetInnerHTML:{__html:__incipitHtml}})`
    : `${rendererVar}("code",{className:${classNameVar}+" hljs",dangerouslySetInnerHTML:{__html:__incipitHtml}})`;
  const originalWithClass = family === 'classic'
    ? `${rendererVar}.default.createElement("code",{className:${classNameVar}},${childrenVar})`
    : `${rendererVar}("code",{className:${classNameVar},children:${childrenVar}})`;
  const highlightedWithoutClass = family === 'classic'
    ? `${rendererVar}.default.createElement("code",{className:"hljs",dangerouslySetInnerHTML:{__html:__incipitHtml}})`
    : `${rendererVar}("code",{className:"hljs",dangerouslySetInnerHTML:{__html:__incipitHtml}})`;
  // The native renderer delegates structured children to the named fallback.
  const guard = component.namedFallback ? `if(typeof ${childrenVar}==="string"){` : '';
  return (
    signature + guard +
    `let ${codeVar}=String(${childrenVar}),__incipitHtml;` +
    `if(${classNameVar}){` +
    `__incipitHtml=${MARKDOWN_CODE_HIGHLIGHT_CALL}${codeVar},${classNameVar});` +
    `if(__incipitHtml!==null&&__incipitHtml!==void 0)return ${highlightedWithClass};` +
    `return ${originalWithClass}` +
    `}` +
    `if(${codeVar}.indexOf("\\n")!==-1){` +
    `__incipitHtml=${MARKDOWN_CODE_HIGHLIGHT_CALL}${codeVar},"");` +
    `if(__incipitHtml!==null&&__incipitHtml!==void 0)return ${highlightedWithoutClass}` +
    `}` + (guard ? '}' : '')
  );
}

function markdownCodeComponentDegraded(content) {
  return [
    content,
    `${padLabel('markdown 代码渲染')}: 降级 (未找到唯一渲染锚点; 流式结束后高亮)`,
  ];
}

function patchMarkdownCodeComponent(content) {
  const components = markdownCodeComponentCandidates(content);
  if (components.length !== 1 || components[0].body == null) {
    return markdownCodeComponentDegraded(content);
  }
  const component = components[0];
  if (markdownCodeComponentBodyIsPatched(component)) {
    return [content, `${padLabel('markdown 代码渲染')}: 已存在`];
  }

  const legacyMatches = regexMatches(MARKDOWN_CODE_COMPONENT_V1_PATCHED_PATTERN, component.text);
  if (legacyMatches.length === 1) {
    const upgradedComponent = component.text.replace(
      MARKDOWN_CODE_COMPONENT_V1_PATCHED_PATTERN,
      (_match, childrenVar, classNameVar, codeVar, reactVar) =>
        markdownCodeComponentReplacement(
          { ...component, childrenVar, classNameVar },
          { family: 'classic', rendererVar: reactVar, codeVar },
        ),
    );
    const upgraded = content.slice(0, component.start) +
      upgradedComponent +
      content.slice(component.closeIndex + 1);
    if (!renderTimeMarkdownCodeIsPatched(upgraded)) return markdownCodeComponentDegraded(content);
    return [upgraded, `${padLabel('markdown 代码渲染')}: 已升级`];
  }

  const shape = rawMarkdownCodeComponentPrefix(component);
  if (!shape) return markdownCodeComponentDegraded(content);
  const prefixEnd = component.bodyStart + (component.namedFallback ? 0 : shape.length);
  const updated = content.slice(0, component.start) +
    markdownCodeComponentReplacement(component, shape) +
    content.slice(prefixEnd);
  if (!renderTimeMarkdownCodeIsPatched(updated)) return markdownCodeComponentDegraded(content);
  return [updated, `${padLabel('markdown 代码渲染')}: 已写入`];
}

function patchAtMentionEmitterFamily(content) {
  const hasInsert = AT_MENTION_COMMAND_PATCHED_RE.test(content);
  const hasVisible = CLAUDE_VISIBLE_COMMAND_PATCHED_RE.test(content);
  if (hasInsert && hasVisible) {
    return [content, `${padLabel('@引用命令桥')}: 已存在`];
  }

  const matches = content.match(AT_MENTION_COMMAND_ANCHOR_PATTERN) || [];
  if (matches.length !== 1) return null;
  return [
    content.replace(AT_MENTION_COMMAND_ANCHOR_PATTERN, (
      _match,
      functionName,
      subscriptions,
      emitter,
      webviews,
      prefix,
      commandStart,
      vscodeApi,
    ) => {
      const registrations = [];
      if (!hasInsert) {
        registrations.push(
          `${subscriptions}.push(${vscodeApi}.commands.registerCommand("incipit.claudeCode.insertAtMention",async(__incipitMention)=>{if(typeof __incipitMention==="string"){if(!${webviews}.hasVisibleWebview())await ${vscodeApi}.commands.executeCommand("claude-vscode.editor.openLast");let __incipitFire=()=>${emitter}.fire(__incipitMention);setTimeout(__incipitFire,80);setTimeout(__incipitFire,360);return!0}return!1})),`,
        );
      }
      if (!hasVisible) {
        registrations.push(
          `${subscriptions}.push(${vscodeApi}.commands.registerCommand("incipit.claudeCode.hasVisibleWebview",()=>${webviews}.hasVisibleWebview())),`,
        );
      }
      return `function ${functionName}(${subscriptions},${emitter},${webviews}){${prefix}${registrations.join('')}${commandStart}`;
    }
    ),
    `${padLabel('@引用命令桥')}: 已写入`,
  ];
}

function patchAtMentionDeliveryFamily(content) {
  const hasInsert = AT_MENTION_DELIVERY_PATCHED_RE.test(content);
  const hasVisible = CLAUDE_SURFACE_VISIBLE_PATCHED_RE.test(content);
  if (hasInsert && hasVisible) {
    return [content, `${padLabel('@引用命令桥')}: 已存在`];
  }

  const matches = content.match(AT_MENTION_DELIVERY_ANCHOR_PATTERN) || [];
  if (matches.length !== 1) return null;
  return [
    content.replace(AT_MENTION_DELIVERY_ANCHOR_PATTERN, (
      _match,
      setupPrefix,
      subscriptions,
      manager,
      deliverMention,
      _helperParam,
      pluralSuffix,
      commandStart,
      vscodeApi,
    ) => {
      const registrations = [];
      if (!hasInsert) {
        registrations.push(
          `${subscriptions}.push(${vscodeApi}.commands.registerCommand("incipit.claudeCode.insertAtMention",async(__incipitMention)=>{if(typeof __incipitMention!=="string")return!1;await ${deliverMention}(${pluralSuffix ? '[__incipitMention]' : '__incipitMention'});return!0})),`,
        );
      }
      if (!hasVisible) {
        // Fail open on an unexpected surface shape: the overlay treats a
        // rejected or falsy answer as "hide the button forever", silently, and
        // the CodeLens fallback is already suppressed whenever the overlay is
        // desired. A spurious button is recoverable; a vanished entry point is
        // not (R-19).
        registrations.push(
          `${subscriptions}.push(${vscodeApi}.commands.registerCommand("incipit.claudeCode.hasVisibleWebview",()=>{try{for(let __incipitSurface of ${manager}.webviews)if(__incipitSurface.isChatSurface&&__incipitSurface.isVisible())return!0;return!1}catch(__incipitShapeError){return!0}})),`,
        );
      }
      return `${setupPrefix}${registrations.join('')}${commandStart}`;
    }
    ),
    `${padLabel('@引用命令桥')}: 已写入`,
  ];
}

function patchAtMentionCommand(content) {
  const result = patchAtMentionEmitterFamily(content) ||
    patchAtMentionDeliveryFamily(content) ||
    [content, `${padLabel('@引用命令桥')}: 降级 (未找到命令 setup 锚点; companion 引用不可用)`];
  const marker = 'require("./webview/editor-reference.cjs").registerEditorReferences(';
  if (result[0].includes(marker) || /降级/.test(result[1])) return result;
  const pattern = /([\w$]+)\.push\(([\w$]+)\.commands\.registerCommand\("incipit\.claudeCode\.insertAtMention"/g;
  const matches = [...result[0].matchAll(pattern)];
  if (matches.length !== 1) return [content, `${padLabel('@引用命令桥')}: 降级 (未找到唯一编辑器引用入口)`];
  const match = matches[0];
  result[0] = result[0].slice(0, match.index) + `${marker}${match[2]},${match[1]}),` + result[0].slice(match.index);
  result[1] = `${padLabel('@引用命令桥')}: 已写入`;
  return result;
}

function patchDisableImplicitSelectionSend(content) {
  // Patch the SessionState.send selection branch, not the composer-local
  // includeSelection variable. The composer tree shifts often; the semantic
  // boundary is where send would turn `this.selection.value` into a message
  // content block. Incipit uses explicit visible @file references instead.
  const assessmentBefore = assessImplicitSelectionSendContact(content);
  if (assessmentBefore.status === 'patched') {
    return [content, `${padLabel('自动选区发送')}: 已存在`, assessmentBefore];
  }
  if (assessmentBefore.status === 'upstreamSafe') {
    return [content, `${padLabel('自动选区发送')}: 上游已禁用`, assessmentBefore];
  }

  const patchable = [];
  for (const candidate of sessionSendBusinessCandidates(content)) {
    const branches = implicitSelectionBranchMatches(candidate.body);
    for (const branch of branches.unsafe) patchable.push({ candidate, branch });
  }
  if (patchable.length === 1) {
    const { candidate, branch } = patchable[0];
    // Keep the host's assignment and queue bookkeeping intact behind the guard.
    const conditionStart = candidate.bodyStart + branch.index + 'if('.length;
    const updated = content.slice(0, conditionStart) +
      `!1&&(${branch.condition})` +
      content.slice(conditionStart + branch.condition.length);
    const assessment = assessImplicitSelectionSendContact(updated);
    requireHighRiskContract(
      installContractFromAssessment('install.implicitSelectionSend', '', assessment),
      '自动选区发送',
    );
    return [updated, `${padLabel('自动选区发送')}: 已写入`, assessment];
  }
  requireHighRiskContract(
    installContractFromAssessment('install.implicitSelectionSend', '', assessmentBefore),
    '自动选区发送',
  );
  throw new Error(`Claude Code 扩展结构已变化,未找到唯一的 自动选区发送 可补丁位置。`);
}

function patchStreamUnhandledCase(content) {
  if (STREAM_UNHANDLED_CASE_PATCHED_RE.test(content)) {
    const assessment = assessStreamUnhandledCaseContact(content);
    requireHighRiskContract(
      installContractFromAssessment('install.streamUnhandledCase', '', assessment),
      '未知流事件保护',
    );
    return [content, `${padLabel('未知流事件保护')}: 已存在`, assessment];
  }
  const matches = content.match(STREAM_UNHANDLED_CASE_PATTERN) || [];
  if (matches.length === 1) {
    const updated = content.replace(
        STREAM_UNHANDLED_CASE_PATTERN,
        (_match, name, value, reason) =>
          `function ${name}(${value},${reason}){try{var __incipitCase=${value}&&typeof ${value}==="object"?{type:${value}.type||null,deltaType:${value}.delta&&${value}.delta.type||null,keys:Object.keys(${value}).slice(0,12),deltaKeys:${value}.delta&&typeof ${value}.delta==="object"?Object.keys(${value}.delta).slice(0,12):[]}:${value};console.warn("[incipit] ignored unknown Claude stream case",__incipitCase,${reason})}catch(_){}}`,
    );
    const assessment = assessStreamUnhandledCaseContact(updated);
    requireHighRiskContract(
      installContractFromAssessment('install.streamUnhandledCase', '', assessment),
      '未知流事件保护',
    );
    return [updated, `${padLabel('未知流事件保护')}: 已写入`, assessment];
  }
  if (matches.length === 0 && streamSwitchesIgnoreUnknownCases(content)) {
    const assessment = assessStreamUnhandledCaseContact(content);
    requireHighRiskContract(
      installContractFromAssessment('install.streamUnhandledCase', '', assessment),
      '未知流事件保护',
    );
    return [content, `${padLabel('未知流事件保护')}: 上游已容错`, assessment];
  }
  throw new Error('Claude Code 扩展结构已变化,未知流事件处理既没有可替换的抛错 helper,也未呈现上游容错 switch。');
}

function patchHostStateSemanticBridge(content) {
  content = content.replace(
    HOST_STATE_BRIDGE_BROKEN_RE,
    (_match, anchor, effectName) =>
      `${anchor},${hostStateBridgeSignalEffect(effectName)}}`,
  );
  if (HOST_STATE_BRIDGE_PATCHED_RE.test(content)) {
    const assessment = assessHostStateBridgeContact(content);
    requireHighRiskContract(
      installContractFromAssessment('install.hostStateBridge', '', assessment),
      '宿主语义桥',
    );
    return [content, `${padLabel('宿主语义桥')}: ok`, assessment];
  }
  const matches = content.match(HOST_STATE_BRIDGE_PATTERN) || [];
  if (matches.length !== 1) {
    const assessment = assessHostStateBridgeContact(content);
    // The semantic bridge is a high-value state source, not a correctness
    // prerequisite. Runtime consumers already fall back to local fiber/DOM
    // probes when the bridge is absent; only a missing SessionState business
    // fingerprint is fatal because that means we may not be looking at the
    // expected host surface at all.
    if (assessment.status === 'failed') {
      requireHighRiskContract(
        installContractFromAssessment('install.hostStateBridge', '', assessment),
        '宿主语义桥',
      );
    }
    return [content, `${padLabel('宿主语义桥')}: 降级 (将使用 fiber/DOM fallback)`, assessment];
  }
  const updated = content.replace(
      HOST_STATE_BRIDGE_PATTERN,
      (_match, anchor, effectName) =>
        `${anchor},${hostStateBridgeSignalEffect(effectName)}`,
  );
  const assessment = assessHostStateBridgeContact(updated);
  requireHighRiskContract(
    installContractFromAssessment('install.hostStateBridge', '', assessment),
    '宿主语义桥',
  );
  return [updated, `${padLabel('宿主语义桥')}: ok`, assessment];
}

function assertExtensionPatchContracts(content) {
  requirePatchContract(cspDirectiveHasTokens(content, 'style-src', [CDN_HOST]), 'extension style-src allows local incipit assets');
  requirePatchContract(cspDirectiveHasTokens(content, 'script-src', [CDN_HOST]), 'extension script-src allows local incipit assets');
  requirePatchContract(cspDirectiveHasTokens(content, 'font-src', [CDN_HOST, 'data:']), 'extension font-src allows incipit fonts');
  requirePatchContract(badgeCommAttachIsPatched(content), 'host badge bridge attached');
  requirePatchContract(assessPrivateMessageGuardContact(content).status === 'patched', 'incipit private messages filtered');
}

function assessWebviewPatchContracts(content) {
  requirePatchContract(implicitSelectionSendIsDisabled(content), 'implicit IDE selection send disabled');
  requirePatchContract(streamUnhandledCaseIsSafe(content), 'unknown stream cases are guarded or upstream-tolerant');

  const renderTimeOk = renderTimeMarkdownCodeIsPatched(content);
  return {
    renderTimeCode: renderTimeOk
      ? `${padLabel('流式代码高亮')}: ok`
      : `${padLabel('流式代码高亮')}: 降级 (流式结束后高亮)`,
    semanticBridge: HOST_STATE_BRIDGE_PATCHED_RE.test(content)
      ? `${padLabel('宿主语义桥')}: ok`
      : `${padLabel('宿主语义桥')}: 降级 (将使用 fiber/DOM fallback)`,
    webview: `${padLabel('webview 契约')}: ${renderTimeOk ? 'ok' : 'degraded'}`,
  };
}

function patchWebviewConfig(content, features, theme, language, installContracts = []) {
  const preamble = buildWebviewConfigPreamble(features, theme, language, installContracts);
  const hadPreamble = WEBVIEW_CONFIG_RE.test(content) || INSTALL_MANIFEST_RE.test(content);
  const stripped = stripWebviewGeneratedPreamble(content);
  const updated = preamble + stripped;
  if (updated === content) {
    return [content, `${padLabel('webview config')}: 已存在`];
  }
  return [
    updated,
    `${padLabel('webview config')}: ${hadPreamble ? '已更新' : '已写入'}`,
  ];
}

// Locate every `.createDiffEditor(<node>,{...})` options object: scan from
// the business-literal seed, take the first top-level object-literal argument
// of that call, and bound it with string-aware brace matching. This is the
// span every Monaco option patch is scoped to — uniqueness checks and
// rewrites never look outside it.
function monacoDiffEditorOptionSpans(content) {
  const spans = [];
  const seed = '.createDiffEditor(';
  let cursor = 0;
  while (true) {
    const hit = content.indexOf(seed, cursor);
    if (hit < 0) break;
    cursor = hit + seed.length;
    let parenDepth = 1;
    let quote = null;
    for (let i = cursor; i < content.length && parenDepth > 0; i += 1) {
      const ch = content[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(') { parenDepth += 1; continue; }
      if (ch === ')') { parenDepth -= 1; continue; }
      if (ch === '{') {
        // Parsing at a bundle offset makes Acorn walk the prefix for line information.
        const parsed = parseHostExpression(content.slice(i));
        const object = parsed?.type === 'SequenceExpression' ? parsed.expressions[0] : parsed;
        const close = object?.type === 'ObjectExpression' ? i + object.end - 1 : -1;
        if (close < 0) break;
        if (parenDepth === 1) {
          let start = hit;
          while (start > 0 && /[\w$.]/.test(content[start - 1])) start -= 1;
          const api = content.slice(start, hit).match(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/)?.[1];
          spans.push({ start: i, end: close + 1, api });
          break;
        }
        // Object literal nested inside another argument expression: skip it.
        i = close;
      }
    }
  }
  return spans;
}

function monacoDiffSpanText(content, span) {
  return content.slice(span.start, span.end);
}

function countInMonacoDiffSpan(content, span, re) {
  return (monacoDiffSpanText(content, span).match(re) || []).length;
}

// Rewrite one span in place. Callers that touch several spans must process
// them in descending `start` order so earlier span offsets stay valid.
function rewriteMonacoDiffSpan(content, span, rewrite) {
  const next = rewrite(monacoDiffSpanText(content, span));
  return content.slice(0, span.start) + next + content.slice(span.end);
}

function monacoDiffInlineSpans(content, spans) {
  return spans.filter(span => MONACO_DIFF_INLINE_MARK_RE.test(monacoDiffSpanText(content, span)));
}

function monacoDiffModalSpans(content, spans) {
  return spans.filter(span => {
    const text = monacoDiffSpanText(content, span);
    return !MONACO_DIFF_INLINE_MARK_RE.test(text) && MONACO_DIFF_MODAL_MARK_RE.test(text);
  });
}

function patchMonacoDiffTheme(content) {
  const label = padLabel('diff 主题');
  const spans = monacoDiffEditorOptionSpans(content);
  if (spans.length === 0) {
    return [content, `${label}: 降级 (未找到 createDiffEditor 选项锚点)`];
  }
  const pending = [];
  for (const span of spans) {
    const options = parseHostExpression(content, span.start);
    const themes = options?.type === 'ObjectExpression' ?
      options.properties.filter(node => propertyName(node) === 'theme') : [];
    if (!span.api || options?.end !== span.end || themes.length > 1 || themes.some(node => node.kind !== 'init')) {
      return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
    }
    const expression = MONACO_DIFF_THEME_EXPR.replace('(m$)', `(${span.api})`);
    const theme = themes[0];
    if (!theme || content.slice(theme.value.start, theme.value.end) !== expression) {
      pending.push({ ...span, theme, expression });
    }
  }
  if (pending.length === 0) return [content, `${label}: 已存在`];
  let updated = content;
  for (const span of pending.sort((a, b) => b.start - a.start)) {
    const start = span.theme ? span.theme.start : span.end - 1;
    const end = span.theme ? span.theme.end : start;
    const needsComma = !/[{,]\s*$/.test(updated.slice(span.start, start));
    const replacement = `${!span.theme && needsComma ? ',' : ''}theme:${span.expression}`;
    updated = updated.slice(0, start) + replacement + updated.slice(end);
  }
  return [updated, `${label}: 已写入`];
}

function patchMonacoDiffFont(content) {
  const label = padLabel('diff 字体/行号');
  const spans = monacoDiffEditorOptionSpans(content);
  if (spans.length === 0) {
    return [content, `${label}: 降级 (未找到 createDiffEditor 选项锚点)`];
  }
  const ops = [];
  for (const span of spans) {
    const needFamily = countInMonacoDiffSpan(content, span, MONACO_DIFF_FONT_FAMILY_PATCHED_RE) === 0;
    let fontSizeEnd;
    if (needFamily) {
      const options = parseHostExpression(monacoDiffSpanText(content, span));
      const sizes = options?.properties.filter(node => propertyName(node) === 'fontSize');
      if (sizes?.length !== 1 || sizes[0].kind !== 'init') {
        return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
      }
      fontSizeEnd = sizes[0].end;
    }
    const lineOff = countInMonacoDiffSpan(content, span, MONACO_DIFF_LINE_NUMBERS_OFF_RE);
    const lineLegacyOn = countInMonacoDiffSpan(content, span, MONACO_DIFF_LINE_NUMBERS_LEGACY_ON_RE);
    const linePatched = countInMonacoDiffSpan(content, span, MONACO_DIFF_LINE_NUMBERS_PATCHED_RE);
    if (lineOff + lineLegacyOn + linePatched !== 1) {
      return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
    }
    if (needFamily || lineOff > 0 || lineLegacyOn > 0) {
      ops.push({ span, fontSizeEnd, lineOff: lineOff > 0, lineLegacyOn: lineLegacyOn > 0 });
    }
  }
  if (ops.length === 0) return [content, `${label}: 已存在`];
  let updated = content;
  for (const op of ops.sort((a, b) => b.span.start - a.span.start)) {
    updated = rewriteMonacoDiffSpan(updated, op.span, text => {
      let next = text;
      if (op.fontSizeEnd !== undefined) {
        next = `${text.slice(0, op.fontSizeEnd)},${MONACO_DIFF_FONT_FAMILY_OPTIONS}${text.slice(op.fontSizeEnd)}`;
      }
      if (op.lineOff) {
        next = next.replace(MONACO_DIFF_LINE_NUMBERS_OFF_RE, 'lineNumbers:"on",lineDecorationsWidth:0');
      } else if (op.lineLegacyOn) {
        next = next.replace(MONACO_DIFF_LINE_NUMBERS_LEGACY_ON_RE, 'lineNumbers:"on",lineDecorationsWidth:0');
      }
      return next;
    });
  }
  return [updated, `${label}: 已写入`];
}

function patchMonacoDiffWordWrap(content) {
  const label = padLabel('diff 换行');
  const spans = monacoDiffEditorOptionSpans(content);
  if (spans.length === 0) {
    return [content, `${label}: 降级 (未找到 createDiffEditor 选项锚点)`];
  }
  const pending = [];
  for (const span of spans) {
    const on = countInMonacoDiffSpan(content, span, MONACO_DIFF_WORD_WRAP_ON_RE);
    const off = countInMonacoDiffSpan(content, span, MONACO_DIFF_WORD_WRAP_OFF_RE);
    if (on + off !== 1) {
      return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
    }
    if (on) pending.push(span);
  }
  if (pending.length === 0) return [content, `${label}: 已存在`];
  let updated = content;
  for (const span of pending.sort((a, b) => b.start - a.start)) {
    updated = rewriteMonacoDiffSpan(updated, span, text =>
      text.replace(MONACO_DIFF_WORD_WRAP_ON_RE, 'wordWrap:"off"'));
  }
  return [updated, `${label}: 已写入`];
}

function patchMonacoDiffOverview(content) {
  const label = padLabel('diff 概览条');
  const spans = monacoDiffEditorOptionSpans(content);
  if (spans.length === 0) {
    return [content, `${label}: 降级 (未找到 createDiffEditor 选项锚点)`];
  }
  const pending = [];
  for (const span of spans) {
    const on = countInMonacoDiffSpan(content, span, MONACO_DIFF_OVERVIEW_ON_RE);
    const off = countInMonacoDiffSpan(content, span, MONACO_DIFF_OVERVIEW_OFF_RE);
    if (on + off !== 1) {
      return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
    }
    if (on) pending.push(span);
  }
  if (pending.length === 0) return [content, `${label}: 已存在`];
  let updated = content;
  for (const span of pending.sort((a, b) => b.start - a.start)) {
    updated = rewriteMonacoDiffSpan(updated, span, text =>
      text.replace(MONACO_DIFF_OVERVIEW_ON_RE, 'renderOverviewRuler:!1'));
  }
  return [updated, `${label}: 已写入`];
}

function patchMonacoDiffInlineLayout(content) {
  const label = padLabel('diff inline 布局');
  const spans = monacoDiffEditorOptionSpans(content);
  const inlineSpans = monacoDiffInlineSpans(content, spans);
  if (inlineSpans.length === 1) {
    const options = parseHostExpression(content, inlineSpans[0].start);
    const spreads = options?.properties.filter(node => node.type === 'SpreadElement' &&
      node.argument.type === 'CallExpression' && node.argument.callee.type === 'Identifier') || [];
    if (spreads.length === 1) {
      const call = spreads[0].argument;
      const definitions = [...content.matchAll(/\bfunction\s+([\w$]+)\s*\(/g)]
        .filter(match => match[1] === call.callee.name)
        .map(match => parseHostExpression(content, match.index)).filter(Boolean);
      if (definitions.length === 1) {
        const fn = definitions[0];
        const returned = fn.body.body.length === 1 && fn.body.body[0].type === 'ReturnStatement' ?
          fn.body.body[0].argument : null;
        const sides = returned?.type === 'ObjectExpression' ?
          returned.properties.filter(node => propertyName(node) === 'renderSideBySide') : [];
        if (sides.length === 1) {
          const value = sides[0].value;
          if (content.slice(value.start, value.end) === '!1') return [content, `${label}: 已存在`];
          if (value.type === 'Identifier' && value.name === fn.params[0]?.name && fn.params.length === 1) {
            // Creation and ResizeObserver both consume the same option factory.
            return [content.slice(0, value.start) + '!1' + content.slice(value.end), `${label}: 已写入`];
          }
        }
      }
      return [content, `${label}: 降级 (未找到唯一布局选项函数)`];
    }
  }
  const resizeHardcoded = (content.match(MONACO_DIFF_INLINE_RESIZE_HARDCODED_RE) || []).length;
  const resizePatched = (content.match(MONACO_DIFF_INLINE_RESIZE_PATCHED_RE) || []).length;
  if (inlineSpans.length !== 1 || resizeHardcoded + resizePatched !== 1) {
    return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
  }
  const span = inlineSpans[0];
  const on = countInMonacoDiffSpan(content, span, MONACO_DIFF_SIDE_BY_SIDE_ON_RE);
  const off = countInMonacoDiffSpan(content, span, MONACO_DIFF_SIDE_BY_SIDE_OFF_RE);
  if (on + off !== 1) {
    return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
  }
  if (on === 0 && resizeHardcoded === 0) {
    return [content, `${label}: 已存在`];
  }
  let updated = content;
  if (on) {
    updated = rewriteMonacoDiffSpan(updated, span, text =>
      text.replace(MONACO_DIFF_SIDE_BY_SIDE_ON_RE, 'renderSideBySide:!1'));
  }
  if (resizeHardcoded) {
    updated = updated.replace(
      MONACO_DIFF_INLINE_RESIZE_HARDCODED_RE,
      '$1(!0),$3.updateOptions({renderSideBySide:!1})',
    );
  }
  return [updated, `${label}: 已写入`];
}

function patchMonacoDiffModalLayout(content) {
  const label = padLabel('diff modal 布局');
  const spans = monacoDiffEditorOptionSpans(content);
  const modalSpans = monacoDiffModalSpans(content, spans);
  if (modalSpans.length !== 1) {
    return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
  }
  const span = modalSpans[0];
  const on = countInMonacoDiffSpan(content, span, MONACO_DIFF_SIDE_BY_SIDE_ON_RE);
  const off = countInMonacoDiffSpan(content, span, MONACO_DIFF_SIDE_BY_SIDE_OFF_RE);
  if (on + off !== 1) {
    return [content, `${label}: 降级 (未找到唯一渲染锚点)`];
  }
  if (on === 0) return [content, `${label}: 已存在`];
  return [
    rewriteMonacoDiffSpan(content, span, text =>
      text.replace(MONACO_DIFF_SIDE_BY_SIDE_ON_RE, 'renderSideBySide:!1')),
    `${label}: 已写入`,
  ];
}

function patchMonacoDiffModalScrollbar(content) {
  const label = padLabel('diff 横向滚动');
  const spans = monacoDiffEditorOptionSpans(content);
  const modalSpans = monacoDiffModalSpans(content, spans);
  if (modalSpans.length !== 1) {
    return [content, `${label}: 降级 (未找到唯一滚动锚点)`];
  }
  const span = modalSpans[0];
  const auto = countInMonacoDiffSpan(content, span, MONACO_DIFF_MODAL_SCROLLBAR_AUTO_RE);
  const legacyHidden = countInMonacoDiffSpan(content, span, MONACO_DIFF_MODAL_SCROLLBAR_LEGACY_HIDDEN_RE);
  if (auto === 1 && legacyHidden === 0) {
    return [content, `${label}: 已存在`];
  }
  if (auto === 0 && legacyHidden === 1) {
    return [
      rewriteMonacoDiffSpan(content, span, text =>
        text.replace(MONACO_DIFF_MODAL_SCROLLBAR_LEGACY_HIDDEN_RE, 'scrollbar:{vertical:"auto",horizontal:"auto"}')),
      `${label}: 已恢复`,
    ];
  }
  return [content, `${label}: 降级 (未找到唯一滚动锚点)`];
}

function patchWebviewIndex(content, features, theme, language, installContracts = []) {
  let updated = stripWebviewGeneratedPreamble(content);
  const statusLines = [];
  const contracts = Array.isArray(installContracts) ? installContracts.slice() : [];
  const record = (name, line, detail = null) =>
    pushInstallContract(contracts, name, line, detail);

  let scrollIntentStatus;
  [updated, scrollIntentStatus] = patchTranscriptFollow(updated);
  statusLines.push(record('install.transcriptFollow', scrollIntentStatus));

  let taskEventStatus;
  [updated, taskEventStatus] = patchTaskEvents(updated);
  statusLines.push(record('install.taskActivityEvents', taskEventStatus));

  let agentMessageStatus;
  [updated, agentMessageStatus] = patchAgentMessages(updated);
  statusLines.push(record('install.agentMessageOwnership', agentMessageStatus));

  let markdownStatus;
  [updated, markdownStatus] = patchMarkdownChildren(updated);
  statusLines.push(record('install.markdownPreprocess', markdownStatus));

  let markdownCodeStatus;
  [updated, markdownCodeStatus] = patchMarkdownCodeComponent(updated);
  statusLines.push(record('install.markdownCodeComponent', markdownCodeStatus));

  let implicitSelectionStatus;
  let implicitSelectionAssessment;
  [updated, implicitSelectionStatus, implicitSelectionAssessment] = patchDisableImplicitSelectionSend(updated);
  contracts.push(installContractFromAssessment(
    'install.implicitSelectionSend',
    implicitSelectionStatus,
    implicitSelectionAssessment,
  ));
  statusLines.push(implicitSelectionStatus);

  let streamUnhandledStatus;
  let streamUnhandledAssessment;
  [updated, streamUnhandledStatus, streamUnhandledAssessment] = patchStreamUnhandledCase(updated);
  contracts.push(installContractFromAssessment(
    'install.streamUnhandledCase',
    streamUnhandledStatus,
    streamUnhandledAssessment,
  ));
  statusLines.push(streamUnhandledStatus);

  let hostStateBridgeStatus;
  let hostStateBridgeAssessment;
  [updated, hostStateBridgeStatus, hostStateBridgeAssessment] = patchHostStateSemanticBridge(updated);
  contracts.push(installContractFromAssessment(
    'install.hostStateBridge',
    hostStateBridgeStatus,
    hostStateBridgeAssessment,
  ));
  statusLines.push(hostStateBridgeStatus);

  // Remove the legacy `acquireVsCodeApi` idempotency wrapper that earlier
  // development builds prepended to this file. Its only consumer has been
  // removed, so the line is stripped if present.
  updated = updated.replace(
    /\(function\(\)\{if\(window\.__cceApiWrap\)[\s\S]*?\}\)\(\);\n/,
    '',
  );

  let diffThemeStatus;
  [updated, diffThemeStatus] = patchMonacoDiffTheme(updated);
  statusLines.push(record('install.monacoDiff.theme', diffThemeStatus));

  let diffFontStatus;
  [updated, diffFontStatus] = patchMonacoDiffFont(updated);
  statusLines.push(record('install.monacoDiff.font', diffFontStatus));

  let diffWrapStatus;
  [updated, diffWrapStatus] = patchMonacoDiffWordWrap(updated);
  statusLines.push(record('install.monacoDiff.wordWrap', diffWrapStatus));

  let diffOverviewStatus;
  [updated, diffOverviewStatus] = patchMonacoDiffOverview(updated);
  statusLines.push(record('install.monacoDiff.overview', diffOverviewStatus));

  let diffInlineLayoutStatus;
  [updated, diffInlineLayoutStatus] = patchMonacoDiffInlineLayout(updated);
  statusLines.push(record('install.monacoDiff.inlineLayout', diffInlineLayoutStatus));

  let diffModalLayoutStatus;
  [updated, diffModalLayoutStatus] = patchMonacoDiffModalLayout(updated);
  statusLines.push(record('install.monacoDiff.modalLayout', diffModalLayoutStatus));

  let diffScrollbarStatus;
  [updated, diffScrollbarStatus] = patchMonacoDiffModalScrollbar(updated);
  statusLines.push(record('install.monacoDiff.modalScrollbar', diffScrollbarStatus));

  const contractStatus = assessWebviewPatchContracts(updated);
  statusLines.push(record('install.renderTimeCode', contractStatus.renderTimeCode));
  if (!statusLines.some(line => /宿主语义桥/.test(line || ''))) {
    statusLines.push(record('install.hostStateBridge', contractStatus.semanticBridge));
  }
  statusLines.push(record('install.webviewContract', contractStatus.webview));

  const hasDynamicImport = DYNAMIC_IMPORT_RE.test(updated);
  const hasStaticImport = STATIC_IMPORT_RE.test(updated);

  if (hasStaticImport) {
    updated = updated.replace(STATIC_IMPORT_RE, '\n');
  }

  if (hasDynamicImport) {
    statusLines.push(record('install.enhanceImport', `${padLabel('enhance.js 注入')}: 已存在`));
  } else {
    updated = updated.replace(/\s+$/, '') + '\n' + IMPORT_MARKER + '\n';
    statusLines.push(record(
      'install.enhanceImport',
      `${padLabel('enhance.js 注入')}: ${hasStaticImport ? '已替换旧版' : '已写入'}`,
    ));
  }

  const configContract = patchContract({
    name: 'install.webviewConfig',
    status: 'patched',
  });
  const [finalUpdated] = patchWebviewConfig(
    updated,
    features,
    theme,
    language,
    [configContract, ...contracts],
  );
  const hadGeneratedPreamble = WEBVIEW_CONFIG_RE.test(content) || INSTALL_MANIFEST_RE.test(content);
  const configStatus = finalUpdated === content
    ? `${padLabel('webview config')}: 已存在`
    : `${padLabel('webview config')}: ${hadGeneratedPreamble ? '已更新' : '已写入'}`;
  statusLines.unshift(configStatus);
  return [finalUpdated, statusLines, [configContract, ...contracts]];
}

// ============================================================
// main install flow
// ============================================================

function installClaudeCodeVSCodeEnhance(resourceRoot, options = {}) {
  // Caller may supply a pre-resolved `target` (from the new multi-target
  // picker flow); otherwise we fall back to legacy "find the latest
  // ~/.vscode/extensions/anthropic.claude-code-*" detection. Either path
  // produces a target that already carries `settingsPath`.
  const {
    home = null,
    target: presetTarget = null,
    extensionsDir = null,
    settingsPath = null,
    preparedCustomIcon = null,
    officialIconPayloads = null,
  } = options;
  const target = presetTarget || findLatestClaudeCodeExtension({ home, extensionsDir, settingsPath });
  const webviewDir = path.dirname(target.webviewIndexJsPath);

  // Validate the complete immutable byte plan before prune/config or extension
  // writes. The selected source is never read again inside the installer.
  const validatedCustomIcon = preparedCustomIcon
    ? validateCustomIconApplyInputs(preparedCustomIcon, officialIconPayloads)
    : null;
  // Refuse known destination-shape hazards before any webview, bundle, or
  // config write. The destinations are inspected again at commit time so a
  // late replacement cannot bypass the icon transaction's regular-file gate.
  const customIconPreflight = validatedCustomIcon ? inspectCustomIconTarget(target) : null;

  pruneRetiredConfigKeys();
  const features = getFeatures();
  const theme = getTheme();
  const language = getLanguage() || 'en';
  // Editor overlay is opt-in + experimental. If it is requested but the
  // editor's Workbench cannot be uniquely + safely confirmed, do NOT abort
  // the whole apply: degrade — apply everything else, skip only the overlay,
  // and surface a mandatory red notice downstream. The user's saved
  // `editorSelectionOverlay` setting is left untouched.
  const overlayRequested = features.editorSelectionOverlay === true;
  const overlayPreflight = preflightWorkbenchOverlayForTarget(target, overlayRequested);
  const overlayDegraded = overlayPreflight && overlayPreflight.status === 'degraded';
  const overlayEffective = overlayRequested && !overlayDegraded;
  const overlayInstallContract = buildWorkbenchOverlayInstallContract(overlayPreflight, overlayRequested);
  const enhancePreamble = buildEnhancePreamble(features, theme, language);
  const themeOverrideBlock = buildThemeOverrideBlock(theme);

  const rootResourceStatuses = [];
  const rootWebviewFiles = [];
  let enhanceScriptWritten = false;
  for (const [relativePath, targetName] of ROOT_WEBVIEW_FILES) {
    const src = resourceFilePath(resourceRoot, relativePath);
    const dst = path.join(webviewDir, targetName);
    let written;
    if (targetName === ENHANCE_TARGET_NAME) {
      written = copyWithTransform(src, dst, content => enhancePreamble + content);
    } else if (targetName === THEME_TARGET_NAME) {
      written = copyWithTransform(src, dst, content => content + themeOverrideBlock);
    } else {
      written = copyIfChanged(src, dst);
    }
    if (targetName === ENHANCE_TARGET_NAME) enhanceScriptWritten = written;
    rootWebviewFiles.push({
      name: targetName,
      path: dst,
      written,
    });
    const label = `${targetName} 复制`;
    rootResourceStatuses.push(
      written
        ? `${padLabel(label)}: 已写入`
        : `${padLabel(label)}: 已存在`,
    );
  }

  // Prune any legacy asset subtrees that earlier versions used to ship.
  let legacyAssetTreesPruned = 0;
  for (const legacy of LEGACY_ASSET_TREES) {
    const legacyDir = path.join(webviewDir, legacy);
    if (fs.existsSync(legacyDir)) {
      fs.rmSync(legacyDir, { recursive: true, force: true });
      legacyAssetTreesPruned++;
    }
  }

  // Local asset subtrees: `mathjax`, `hljs`, and `fonts`.
  let assetWrittenTotal = 0;
  let assetTotal = 0;
  const assetStatusLines = [];
  const assetTrees = [];
  for (const treeName of LOCAL_ASSET_TREES) {
    const srcTree = path.join(resourceRoot, 'data', treeName);
    const dstTree = path.join(webviewDir, treeName);
    const [written, total] = syncAssetTree(srcTree, dstTree, DORMANT_WEBVIEW_ASSET_FILES[treeName]);
    assetWrittenTotal += written;
    assetTotal += total;
    assetTrees.push({
      name: treeName,
      path: dstTree,
      written,
      total,
    });
    const label = `${treeName} 资源`;
    assetStatusLines.push(
      written === 0
        ? `${padLabel(label)}: 已存在 (${total} 个)`
        : `${padLabel(label)}: 已写入 ${written}/${total}`,
    );
  }

  const extJsOriginal = fs.readFileSync(target.extensionJsPath, 'utf8');
  const webviewOriginal = fs.readFileSync(target.webviewIndexJsPath, 'utf8');
  const hostRouteContract = buildHostRouteContract(target, extJsOriginal, webviewOriginal, options.officialManifest);

  // `extension.js`
  let [extJsUpdatedText, extStatusLines, extContracts] = patchExtensionJs(extJsOriginal);
  extContracts.unshift(hostRouteContract);
  extStatusLines.unshift(renderHostRouteStatus(hostRouteContract));
  let extJsHeadStatus;
  [extJsUpdatedText, extJsHeadStatus] = patchExtensionHtmlHead(extJsUpdatedText, theme);
  extStatusLines.push(extJsHeadStatus);
  pushInstallContract(extContracts, 'install.extensionHtmlHead', extJsHeadStatus, {
    palette: normalizedPalette(theme),
  });
  extContracts.push(overlayInstallContract);
  const extJsUpdated = extJsUpdatedText !== extJsOriginal;

  // `webview/index.js`
  const [webviewUpdatedText, webviewStatusLines, installContracts] = patchWebviewIndex(
    webviewOriginal,
    features,
    theme,
    language,
    extContracts,
  );
  const webviewUpdated = webviewUpdatedText !== webviewOriginal;

  // Both bundles are patched and proven parseable before either one reaches
  // disk. Patching `webview/index.js` can still fail closed after `extension.js`
  // is already rewritten, and a half-patched target has no rollback path — the
  // user's only way out is `incipit restore`.
  assertPatchedBundleParses(extJsOriginal, extJsUpdatedText, target.extensionJsPath);
  assertPatchedBundleParses(webviewOriginal, webviewUpdatedText, target.webviewIndexJsPath);
  if (extJsUpdated) {
    atomicWrite(target.extensionJsPath, extJsUpdatedText);
  }
  if (webviewUpdated) {
    atomicWrite(target.webviewIndexJsPath, webviewUpdatedText);
  }

  // Install the bundled serif system fonts for hosts that resolve user font
  // names outside the webview font-face scope. The chat input now follows
  // the generated webview CSS variables, so apply no longer writes
  // `chat.fontFamily` / `chat.fontSize` into the host's global settings.
  const serifWritten = installSerifSystemFonts(resourceRoot);
  const serifStatus = serifWritten > 0
    ? `已写入 ${serifWritten}/${SYSTEM_FONT_FILES.length}`
    : `已存在 (${SYSTEM_FONT_FILES.length} 个)`;

  // The companion extension is the default reference entry (CodeLens) and is
  // always installed alongside the patch — it is not gated by the
  // experimental editor-overlay feature flag.
  const companionExtension = installCompanionExtension(resourceRoot, target);

  // The editor overlay is opt-in + experimental. Per the 2026-05-16 design
  // override, NO overlay failure mode may abort the user's whole apply:
  //   - preflight unconfirmable target  -> degrade (effective=false)
  //   - any apply-time throw while it was *requested* (sha drift, command
  //     bridge shape change, missing restore point, or a throwing cleanup
  //     of some *other* incipit-patched Workbench) -> caught and degraded
  // Everything else still applies; the degrade is surfaced as a mandatory
  // red notice; the user's saved `editorSelectionOverlay` is left intact.
  // Throws while overlay is NOT requested (the disable/cleanup path) keep
  // their original fail-closed behavior — out of this override's scope.
  let workbenchOverlay;
  let overlayDegradeReason = null;
  let overlayDegradeMessage = null;
  let overlayDegradeCandidates = [];
  if (overlayDegraded) {
    overlayDegradeReason = overlayPreflight.reason || 'unknown';
    overlayDegradeMessage = overlayPreflight.message || null;
    overlayDegradeCandidates = overlayPreflight.candidates || [];
  }
  try {
    workbenchOverlay = applyWorkbenchOverlayForTarget(target, overlayEffective, theme);
  } catch (exc) {
    if (!overlayRequested) throw exc;
    workbenchOverlay = { status: 'off', enabled: false };
    if (!overlayDegraded) {
      overlayDegradeReason = 'apply-error';
      overlayDegradeMessage = exc && exc.message ? exc.message : String(exc);
    }
  }
  if (overlayRequested && (overlayDegraded || overlayDegradeReason)) {
    workbenchOverlay.status = 'degraded';
    workbenchOverlay.requested = true;
    workbenchOverlay.degradeReason = overlayDegradeReason || 'unknown';
    workbenchOverlay.degradeMessage = overlayDegradeMessage;
    workbenchOverlay.degradeCandidates = overlayDegradeCandidates;
  }

  const customIcon = validatedCustomIcon
    ? applyCustomIconPlan(target, validatedCustomIcon, {}, customIconPreflight)
    : {
        status: 'official-unmanaged',
        sourcePath: null,
        sourceType: null,
        sourceSha256: null,
        files: [],
        written: 0,
        total: 0,
      };

  const statusLines = [
    ...rootResourceStatuses,
    ...assetStatusLines,
    ...extStatusLines,
    ...webviewStatusLines,
    `${padLabel('编辑器浮层')}: ${workbenchOverlay.status}`,
    `${padLabel('serif 系统字体')}: ${serifStatus}`,
    ...(customIcon.status === 'customized'
      ? [`${padLabel('自定义图标')}: ${customIcon.written > 0 ? `已写入 ${customIcon.written}/${customIcon.total}` : `已存在 (${customIcon.total} 个)`}`]
      : []),
  ];

  return {
    target,
    enhanceScriptWritten,
    extensionJsUpdated: extJsUpdated,
    webviewIndexUpdated: webviewUpdated,
    assetFilesWritten: assetWrittenTotal,
    assetFilesTotal: assetTotal,
    serifFontsInstalled: serifWritten,
    report: {
      webviewDir,
      rootWebviewFiles,
      assetTrees,
      extensionJs: {
        path: target.extensionJsPath,
        updated: extJsUpdated,
        statusLines: extStatusLines,
      },
      webviewIndex: {
        path: target.webviewIndexJsPath,
        updated: webviewUpdated,
        statusLines: webviewStatusLines,
      },
      systemFonts: {
        written: serifWritten,
        total: SYSTEM_FONT_FILES.length,
      },
      customIcon,
      workbenchOverlay,
      companionExtension,
      legacyAssetTreesPruned,
      installContracts,
    },
    statusLines,
    features,
    theme,
  };
}

module.exports = {
  CLAUDE_CODE_EXTENSION_PREFIX,
  ROOT_WEBVIEW_FILES,
  LOCAL_ASSET_TREES,
  LEGACY_ASSET_TREES,
  SYSTEM_FONT_FILES,
  extensionRoot,
  vscodeUserSettingsPath,
  userFontDir,
  findLatestClaudeCodeExtension,
  installClaudeCodeVSCodeEnhance,
  removeCompanionExtensions,
  padLabel,
  __test: {
    COMPANION_EXTENSION_PREFIX,
    installCompanionExtension,
    companionExtensionVersion,
    patchExtensionJs,
    patchCspDirective,
    patchExtensionHtmlHead,
    patchWebviewIndex,
    buildWebviewConfigPreamble,
    normalizedPalette,
    MONACO_DIFF_THEMES,
    patchHostStateSemanticBridge,
    patchAtMentionCommand,
    patchMarkdownCodeComponent,
    renderTimeMarkdownCodeIsPatched,
    buildWorkbenchOverlayInstallContract,
    buildHostRouteContract,
    assertExtensionPatchContracts,
    assessWebviewPatchContracts,
    assessImplicitSelectionSendContact,
    patchDisableImplicitSelectionSend,
    assessHostStateBridgeContact,
    monacoDiffEditorOptionSpans,
    patchMonacoDiffTheme,
    patchMonacoDiffFont,
    patchMonacoDiffWordWrap,
    patchMonacoDiffOverview,
    patchMonacoDiffInlineLayout,
    patchMonacoDiffModalLayout,
    patchMonacoDiffModalScrollbar,
    validateCustomIconApplyInputs,
    inspectCustomIconTarget,
    applyCustomIconPlan,
  },
};
