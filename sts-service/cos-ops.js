/**
 * 服务端 COS 写操作（删除/复制/HEAD）—— 唯一实现，供云函数部署包直接引用。
 * 实现文件放在 cloudfunctions/cos-sts/cos-ops.js —— 它是 SCF 部署目录，
 * 打包时必须自包含；sts-service/ 只是测试/文档引用路径，这里转发避免两份逻辑漂移。
 */
module.exports = require('../cloudfunctions/cos-sts/cos-ops.js');
