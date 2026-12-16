"use strict";

// 書き込み中でも、種目ごとの枠・対戦・選手を同じ時点で集計する。
const {parentPort,workerData}=require("node:worker_threads");
const Database=require("better-sqlite3");
const {createHistoricalReviewStore}=require("../historical-review");
const sql=new Database(workerData.file,{readonly:true,fileMustExist:true});
try {
  const store=createHistoricalReviewStore(null,sql);
  parentPort.postMessage(sql.transaction(store[workerData.view])());
} finally {
  sql.close();
}
