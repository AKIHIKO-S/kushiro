"use strict";

// web-push 4 の読み取り専用エクスポートと分け、配送テストでは外部送信だけを差し替える。
const { generateVAPIDKeys, setVapidDetails, sendNotification } = require("web-push");
module.exports = { generateVAPIDKeys, setVapidDetails, sendNotification };
