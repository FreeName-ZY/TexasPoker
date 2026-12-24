'use strict';

/**
 * 固定快捷语音（斗地主式语音包）清单。
 * - 服务器只认这里的白名单：客户端发送 { type: 'quick_voice', id }，服务端校验后广播给房间所有人。
 * - 音频文件放在 public/voice-lines/ 下，客户端按 file 字段播放；/api/info 的 quickVoices 会下发本清单。
 * - 想加新语音：把音频（wav/mp3）放进 public/voice-lines/，在这里追加一条即可（id 唯一、短句 short 用于座位气泡）。
 */
const QUICK_VOICES = [
  {
    id: 'lbw-cappuccino',
    speaker: '卢本伟',
    short: '给阿姨倒一杯卡布奇诺',
    text: '给阿姨倒一杯卡布奇诺，开始你的炸弹秀，炸他炸他，漂亮！',
    file: 'voice-lines/lbw-cappuccino.wav',
    duration: 8.1,
  },
  {
    id: 'zz1tai-aha',
    speaker: '姿态',
    short: '啊哈',
    text: '啊哈',
    file: 'voice-lines/zz1tai-aha.wav',
    duration: 2.7,
    // 暂用姿态「喂，你好啊」原声占位；拿到干净的「啊哈」原声后直接替换同名 wav 并去掉 note 即可
    note: '占位音频：姿态「喂，你好啊」，替换 public/voice-lines/zz1tai-aha.wav 即可换成「啊哈」原声',
  },
  {
    id: 'lbw-no-cheat',
    speaker: '卢本伟',
    short: '我卢本伟没有开挂',
    text: '我卢本伟没有开挂！',
    file: 'voice-lines/lbw-no-cheat.wav',
    duration: 2.25,
  },
  {
    id: 'lbw-17-cards',
    speaker: '卢本伟',
    short: '十七张牌你能秒我？',
    text: '十七张牌你能秒我？你能秒杀我？你今天能十七张牌把卢本伟秒了，我当场就把这个电脑屏幕吃掉！',
    file: 'voice-lines/lbw-17-cards.wav',
    duration: 11.15,
  },
  /* ---------- 赌神名场面 ---------- */
  {
    id: 'dushen-verify',
    speaker: '赌神',
    short: '我要验牌！',
    text: '我要验牌！',
    file: 'voice-lines/dushen-verify.wav',
    duration: 2.1,
  },
  {
    id: 'dushen-cards-ok',
    speaker: '赌神',
    short: '牌没有问题',
    text: '牌没有问题',
    file: 'voice-lines/dushen-cards-ok.wav',
    duration: 1.4,
  },
  {
    id: 'dushen-xiaobiesan',
    speaker: '赌神',
    short: '小瘪三',
    text: '小瘪三',
    file: 'voice-lines/dushen-xiaobiesan.wav',
    duration: 1.45,
  },
  {
    id: 'dushen-buyongkan',
    speaker: '赌神',
    short: '不用看了',
    text: '不用看了',
    file: 'voice-lines/dushen-buyongkan.wav',
    duration: 0.93,
  },
  /* ---------- 短视频打牌梗 ---------- */
  {
    id: 'dapai-qizhi',
    speaker: '打牌梗',
    short: '打牌要的就是这个气质',
    text: '打牌要的就是这个气质',
    file: 'voice-lines/dapai-qizhi.wav',
    duration: 2.1,
  },
  /* ---------- 卢本伟赌怪 ---------- */
  {
    id: 'lbw-duguai',
    speaker: '卢本伟',
    short: '赌怪',
    text: '你们可能不知道只用 20 万赢到 578 万是什么概念，我们一般只会用两个字来形容这种人：赌怪！',
    file: 'voice-lines/lbw-duguai.wav',
    duration: 9.65,
  },
  /* ---------- 欢乐斗地主原梗 ---------- */
  {
    id: 'ddz-good-play',
    speaker: '欢乐斗地主',
    short: '你的牌打得也太好了',
    text: '你的牌打得也太好了！',
    file: 'voice-lines/ddz-good-play.wav',
    duration: 1.9,
  },
  {
    id: 'ddz-super-double',
    speaker: '欢乐斗地主',
    short: '超级加倍',
    text: '超级加倍！',
    file: 'voice-lines/ddz-super-double.wav',
    duration: 1.4,
  },
  {
    id: 'ddz-one-card',
    speaker: '欢乐斗地主',
    short: '我就一张牌了',
    text: '我就一张牌了！',
    file: 'voice-lines/ddz-one-card.wav',
    duration: 1.6,
  },
  {
    id: 'ddz-dedede',
    speaker: '欢乐斗地主',
    short: '得得得得得得得得得得得得',
    text: '得得得得得得得得得得得得',
    file: 'voice-lines/ddz-dedede.wav',
    duration: 7.2,
  },
  /* ---------- 文松小品斗地主 ---------- */
  {
    id: 'wensong-wozha',
    speaker: '文松',
    short: '我炸！大哥蒙了吧，脑瓜子是不是嗡嗡的！',
    text: '我炸！大哥蒙了吧，脑瓜子是不是嗡嗡的！',
    file: 'voice-lines/wensong-wozha.wav',
    duration: 10.58,
  },
];

const QUICK_VOICE_COOLDOWN_MS = 1500; // 同一玩家两次发送的最小间隔

const BY_ID = new Map(QUICK_VOICES.map((v) => [v.id, v]));

/** 按 id 取白名单条目；不存在返回 null */
function getQuickVoice(id) {
  return BY_ID.get(String(id == null ? '' : id)) || null;
}

/** 下发给客户端的公开清单（不含内部备注以外的敏感内容，这里全部字段都可公开） */
function publicQuickVoices() {
  return QUICK_VOICES.map((v) => ({
    id: v.id,
    speaker: v.speaker,
    short: v.short,
    text: v.text,
    file: v.file,
    duration: v.duration,
    note: v.note || '',
  }));
}

module.exports = { QUICK_VOICES, QUICK_VOICE_COOLDOWN_MS, getQuickVoice, publicQuickVoices };
