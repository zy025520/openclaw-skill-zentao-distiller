OpenClaw 插件开发规范文档 (openclaw-docs.md)

1. 框架核心逻辑OpenClaw 是一个基于 Node.js 的轻量级插件化框架，专门用于对接飞书（Lark）机器人。Skill (技能): 插件的核心单元。Trigger (触发器): 定义插件何时运行（如：提及机器人、特定关键词）。Handler (处理器): 执行具体的逻辑代码。
2. 标准目录结构Plaintext/skills
  └── echo-plugin/
      ├── index.js        # 插件入口
      └── package.json    # 依赖管理
3. 最简 Echo Skill 示例 (index.js)这是 Cursor 编写代码时应参考的“标准模版”：JavaScriptconst { Skill } = require('@openclaw/sdk');

/**
 * 一个简单的回声插件
 * 功能：用户发送什么，机器人回复什么
 */
class EchoSkill extends Skill {
    constructor() {
        super({
            name: 'echo-skill',
            description: '复读机插件',
            // 触发规则：当在群聊或私聊中被提及(Mention)时触发
            triggers: [
                { type: 'mention' }, 
                { type: 'keyword', rule: /.*/ } // 匹配所有文本
            ]
        });
    }

    /**
     * 核心处理函数
     * @param {Context} ctx OpenClaw 上下文对象
     */
    async handle(ctx) {
        // 1. 获取用户发送的文本内容
        const userInput = ctx.message.content.text;

        // 2. 调用飞书 API 进行回复
        // OpenClaw 封装了简易回复方法：ctx.reply
        try {
            await ctx.reply({
                msg_type: 'text',
                content: {
                    text: `[Echo]: ${userInput}`
                }
            });
        } catch (error) {
            console.error('回复失败:', error);
        }
    }
}

module.exports = EchoSkill;
4. 常用飞书 API 调用模式 (基于 ctx 对象)在 OpenClaw 中，ctx 对象是与飞书交互的桥梁：功能代码示例回复文本ctx.reply({ msg_type: 'text', content: { text: '内容' } })回复富文本ctx.reply({ msg_type: 'post', content: { post: { ... } } })获取发送者 IDconst userId = ctx.message.sender.sender_id.open_id;获取群聊 IDconst chatId = ctx.message.chat_id;5. 常见限制与注意事项异步处理: handle 函数必须是 async 异步函数。权限: 确保飞书应用后台已开通“接收消息”和“读取消息内容”权限。消息类型: 飞书支持 text, post, image, interactive (消息卡片)。