/**
 * 替换本函数即可接入具体 AI。
 *
 * 入参 message 字段：
 * - messageId, conversationId, userId
 * - messageType: "text" | "image"
 * - text: 文本；图片消息可能为空
 * - resourceRefs: 轮询结果里的资源引用，图片原样传入
 * - source: "poll" | "event"
 *
 * 返回 { text } 会发到会话；返回 { skip: true, reason } 表示这条不回。
 * 抛错会暂停该会话，并且不会补发。
 */
export async function generateReply() {
  const error = new Error('AI 尚未接入。请实现 src/ai.js 的 generateReply')
  error.code = 'AI_NOT_CONFIGURED'
  throw error
}
