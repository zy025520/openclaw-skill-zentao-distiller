// test.js 示例
require('dotenv').config();
const { processTicket } = require('./index'); // 假设核心逻辑封装在这个函数里

async function run() {
    const ticketId = process.argv[2] || '269024';
    console.log(`开始本地测试提取工单 ${ticketId}...`);
    const result = await processTicket(ticketId, { cleanup: false });
    console.log('处理完成，文档路径：', result.filePath);
    console.log('文档文件名：', result.fileName);
}

run().catch((err) => {
    console.error('本地测试失败：', err.message || err);
    process.exit(1);
});