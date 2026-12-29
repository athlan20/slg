# Worker 结算连接诊断

建造、征兵、城防、科技、NPC 袭击、黄巾、集结、势力围攻和老巢、赤壁风向切换在事务提交后沿用原连接发送通知，完成后归还。主池容量保持 2。已经释放连接再推送的任务可以继续从池借用。

查找日志 `[worker-settlement]`，按 task 和 stage 区分 checkout（借用失败）、transaction（提交前失败）、notify（已提交后的通知失败）。reason 为 pool_timeout、read_timeout 或数据库错误码等。elapsed_ms 从申请连接开始计时。成功借用等待至少 100ms 时另记 pool_ms 和 waiting。相同诊断节流 10 秒，DIAG_LOG=0 时关闭。可关联同刻的 db-pool、db-conn 和 Worker 任务失败日志。

提交后的通知异常上抛供任务计数，禁止回滚或重做已提交的结算。核对数据库状态和客户端补查，不能仅凭任务报错判断结算失败。
