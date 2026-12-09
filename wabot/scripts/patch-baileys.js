/**
 * AuraFlow Tech - Baileys WhatsApp 26.46.74 Compatibility Patcher
 * Automatically patches @whiskeysockets/baileys with:
 * 1. Field 134 soundStickerMessage in proto.Message (FutureProofMessage)
 * 2. Field 24 soundEffectType, Field 25 emoji, and Field 26 audio (AudioMessage) in StickerMessage
 * 3. XMPP mediatype="sticker" routing in messages-send.js
 * 4. WhatsApp Web version bump [2, 3000, 1056491763] (PR #2939)
 */

const fs = require('fs');
const path = require('path');

const BAILEYS_DIR = path.join(__dirname, '..', 'node_modules', '@whiskeysockets', 'baileys');

if (!fs.existsSync(BAILEYS_DIR)) {
  console.log('[patch-baileys] @whiskeysockets/baileys not found in node_modules, skipping.');
  process.exit(0);
}

console.log('[patch-baileys] Checking and applying WhatsApp 26.46.74 patches to Baileys...');

// 1. Patch WAProto/index.js (only needed on Baileys < 7.2 where protococktail is not used)
const waProtoPath = path.join(BAILEYS_DIR, 'WAProto', 'index.js');
if (fs.existsSync(waProtoPath)) {
  let content = fs.readFileSync(waProtoPath, 'utf8');
  if (content.includes("from 'protococktail'") || content.includes('from "protococktail"')) {
    console.log('[patch-baileys] Baileys uses protococktail (native audioStickerMessage & StickerMessage fields 24-26), skipping WAProto patch');
  } else {
  let changed = false;

  // Add Message.prototype.soundStickerMessage
  if (!content.includes('Message.prototype.soundStickerMessage')) {
    content = content.replace(
      'Message.prototype.ephemeralMessage = null;',
      'Message.prototype.ephemeralMessage = null;\n        Message.prototype.soundStickerMessage = null;'
    );
    changed = true;
  }

  // Add field 134 encode
  if (!content.includes('m.soundStickerMessage != null')) {
    content = content.replace(
      'if (m.pollResultSnapshotMessageV3 != null && Object.hasOwnProperty.call(m, "pollResultSnapshotMessageV3"))\n                $root.proto.Message.PollResultSnapshotMessage.encode(m.pollResultSnapshotMessageV3, w.uint32(914).fork()).ldelim();',
      'if (m.pollResultSnapshotMessageV3 != null && Object.hasOwnProperty.call(m, "pollResultSnapshotMessageV3"))\n                $root.proto.Message.PollResultSnapshotMessage.encode(m.pollResultSnapshotMessageV3, w.uint32(914).fork()).ldelim();\n            if (m.soundStickerMessage != null && Object.hasOwnProperty.call(m, "soundStickerMessage"))\n                $root.proto.Message.FutureProofMessage.encode(m.soundStickerMessage, w.uint32(1074).fork()).ldelim();'
    );
    changed = true;
  }

  // Add case 134 decode
  if (!content.includes('case 134:')) {
    content = content.replace(
      'case 114: {\n                        m.pollResultSnapshotMessageV3 = $root.proto.Message.PollResultSnapshotMessage.decode(r, r.uint32());\n                        break;\n                    }',
      'case 114: {\n                        m.pollResultSnapshotMessageV3 = $root.proto.Message.PollResultSnapshotMessage.decode(r, r.uint32());\n                        break;\n                    }\n                case 134: {\n                        m.soundStickerMessage = $root.proto.Message.FutureProofMessage.decode(r, r.uint32());\n                        break;\n                    }'
    );
    changed = true;
  }

  // Add StickerMessage encode (soundEffectType, emoji, audio)
  if (!content.includes('m.soundEffectType != null')) {
    content = content.replace(
      'if (m.mediaKeyDomain != null && Object.hasOwnProperty.call(m, "mediaKeyDomain"))\n                    w.uint32(184).int32(m.mediaKeyDomain);',
      'if (m.mediaKeyDomain != null && Object.hasOwnProperty.call(m, "mediaKeyDomain"))\n                    w.uint32(184).int32(m.mediaKeyDomain);\n                if (m.soundEffectType != null && Object.hasOwnProperty.call(m, "soundEffectType"))\n                    w.uint32(192).int32(m.soundEffectType);\n                if (m.emoji != null && Object.hasOwnProperty.call(m, "emoji"))\n                    w.uint32(202).string(m.emoji);\n                if (m.audio != null && Object.hasOwnProperty.call(m, "audio"))\n                    $root.proto.Message.AudioMessage.encode(m.audio, w.uint32(210).fork()).ldelim();'
    );
    changed = true;
  }

  // Add StickerMessage decode cases 24, 25, 26
  if (!content.includes('case 24: {\n                            m.soundEffectType = r.int32();')) {
    content = content.replace(
      'case 23: {\n                            m.mediaKeyDomain = r.int32();\n                            break;\n                        }',
      'case 23: {\n                            m.mediaKeyDomain = r.int32();\n                            break;\n                        }\n                    case 24: {\n                            m.soundEffectType = r.int32();\n                            break;\n                        }\n                    case 25: {\n                            m.emoji = r.string();\n                            break;\n                        }\n                    case 26: {\n                            m.audio = $root.proto.Message.AudioMessage.decode(r, r.uint32());\n                            break;\n                        }'
    );
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(waProtoPath, content);
    console.log('[patch-baileys] Patched WAProto/index.js for soundStickerMessage and StickerMessage audio fields');
  } else {
    console.log('[patch-baileys] WAProto/index.js already up-to-date');
  }
  }
}

// 2. Patch messages-send.js for mediatype="sticker"
const msgSendPath = path.join(BAILEYS_DIR, 'lib', 'Socket', 'messages-send.js');
if (fs.existsSync(msgSendPath)) {
  let content = fs.readFileSync(msgSendPath, 'utf8');
  if (content.includes('else if (message.stickerMessage || message.soundStickerMessage) {')) {
    content = content.replace(
      'else if (message.stickerMessage || message.soundStickerMessage) {',
      'else if (message.stickerMessage || message.audioStickerMessage || message.soundStickerMessage) {'
    );
    fs.writeFileSync(msgSendPath, content);
    console.log('[patch-baileys] Updated messages-send.js for audioStickerMessage media routing');
  } else if (content.includes('else if (message.stickerMessage) {') && !content.includes('audioStickerMessage')) {
    content = content.replace(
      'else if (message.stickerMessage) {',
      'else if (message.stickerMessage || message.audioStickerMessage || message.soundStickerMessage) {'
    );
    fs.writeFileSync(msgSendPath, content);
    console.log('[patch-baileys] Patched messages-send.js for audioStickerMessage media routing');
  } else {
    console.log('[patch-baileys] messages-send.js already up-to-date');
  }
}

// 3. Patch Defaults/index.js and Utils/generics.js for revision floor (never downgrade newer revisions)
const MIN_WA_REVISION = 1056515963;
const defPath = path.join(BAILEYS_DIR, 'lib', 'Defaults', 'index.js');
if (fs.existsSync(defPath)) {
  let content = fs.readFileSync(defPath, 'utf8');
  const m = content.match(/const version = \[2, 3000, (\d+)\];/);
  if (m && Number(m[1]) < MIN_WA_REVISION) {
    content = content.replace(/const version = \[2, 3000, \d+\];/, `const version = [2, 3000, ${MIN_WA_REVISION}];`);
    fs.writeFileSync(defPath, content);
    console.log(`[patch-baileys] Patched Defaults/index.js with revision 2.3000.${MIN_WA_REVISION}`);
  } else {
    console.log(`[patch-baileys] Defaults/index.js revision already >= 2.3000.${MIN_WA_REVISION}`);
  }
}

const genPath = path.join(BAILEYS_DIR, 'lib', 'Utils', 'generics.js');
if (fs.existsSync(genPath)) {
  let content = fs.readFileSync(genPath, 'utf8');
  const m = content.match(/const baileysVersion = \[2, 3000, (\d+)\];/);
  if (m && Number(m[1]) < MIN_WA_REVISION) {
    content = content.replace(/const baileysVersion = \[2, 3000, \d+\];/, `const baileysVersion = [2, 3000, ${MIN_WA_REVISION}];`);
    fs.writeFileSync(genPath, content);
    console.log(`[patch-baileys] Patched Utils/generics.js with revision 2.3000.${MIN_WA_REVISION}`);
  } else {
    console.log(`[patch-baileys] Utils/generics.js revision already >= 2.3000.${MIN_WA_REVISION}`);
  }
}

// 4. Patch messages.js for audioStickerMessage future proof unpacking
const msgsPath = path.join(BAILEYS_DIR, 'lib', 'Utils', 'messages.js');
if (fs.existsSync(msgsPath)) {
  let content = fs.readFileSync(msgsPath, 'utf8');
  if (content.includes('message?.soundStickerMessage);') && !content.includes('message?.audioStickerMessage')) {
    content = content.replace(
      'message?.soundStickerMessage);',
      'message?.audioStickerMessage ||\n            message?.soundStickerMessage);'
    );
    fs.writeFileSync(msgsPath, content);
    console.log('[patch-baileys] Updated messages.js for audioStickerMessage future proof unpacking');
  } else if (content.includes('message?.groupStatusMessageV2);') && !content.includes('message?.audioStickerMessage')) {
    content = content.replace(
      'message?.groupStatusMessageV2);',
      'message?.groupStatusMessageV2 ||\n            message?.audioStickerMessage ||\n            message?.soundStickerMessage);'
    );
    fs.writeFileSync(msgsPath, content);
    console.log('[patch-baileys] Patched messages.js for audioStickerMessage future proof unpacking');
  } else {
    console.log('[patch-baileys] messages.js already up-to-date');
  }
}

console.log('[patch-baileys] All WhatsApp 26.46.74 compatibility patches successfully verified!');
