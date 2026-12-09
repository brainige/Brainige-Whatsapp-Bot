"use strict"
/* One isolated chat-or-dashboard command run. The parent compares two fresh
   executions so side effects cannot contaminate each other. */
const fs = require("fs")
const path = require("path")
const projectRoot = process.cwd()
const [root, source, command, resultFile] = process.argv.slice(2)
let db
async function main() {
    process.chdir(root)
    const config = require(path.join(projectRoot, "src/config"))
    const state = require(path.join(projectRoot, "src/state"))
    db = require(path.join(projectRoot, "src/db"))
    const admin = require(path.join(projectRoot, "src/admin"))
    const logging = require(path.join(projectRoot, "src/logging"))
    const { normalize, canonicalize } = require(path.join(projectRoot, "src/text"))
    const calls = { learn: [], media: [] }
    admin.init({
        knowledgeDB: db.knowledgeDB, convoDB: db.convoDB, reviewDB: db.reviewDB,
        reviewNext: db.reviewNext, reviewQueueCount: db.reviewQueueCount, reviewDelete: db.reviewDelete,
        learn: async (q, a) => { calls.learn.push([q, a]); return q !== "bad" },
        commitKnowledge: async () => true, buildDigestText: () => "Synthetic digest",
        saveKnowledgeJSON: () => { }, refreshKnowledgeCache: () => { }, refreshKnowledgeCacheEmbeddings: () => { },
        isGarbage: text => String(text).includes("garbage"), isFiller: () => false,
        hasMinimumMeaningfulContent: () => true,
        sendMediaFile: async (...args) => { calls.media.push(args.map(value => typeof value === "string" ? value : "fake-client")) }
    })
    state.selfChatId = "owner@c.us"
    state.adminClient = { fake: true }
    state.embedReady = false
    state.persistentMemory = {}
    state.knowledgeCache = [
        { id: 1, message: "existing question", reply: "old answer", uses: 2, embedding: null },
        { id: 2, message: "garbage entry", reply: "garbage answer", uses: 0, embedding: null }
    ]
    state.knowledge.entries = state.knowledgeCache.map(row => ({ message: row.message, reply: row.reply }))
    state.convoMemory.set("123@c.us", { messages: [], lastActivity: Date.now() - 5000, profile: { tone: "neutral" } })
    state.settings.blacklist = ["existing@c.us"]
    state.settings.learnBlock = ["existing@c.us"]
    state.settings.groupWhitelist = ["existing@g.us"]
    const insertKnowledge = db.knowledgeDB.prepare("INSERT INTO knowledge(message,reply,uses) VALUES(?,?,?)")
    for (const row of state.knowledgeCache) insertKnowledge.run(normalize(canonicalize(row.message)), row.reply, row.uses)
    db.convoDB.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)").run("123@c.us", "synthetic", "in", 1000)
    db.convoDB.prepare("INSERT INTO conversations(user,message,direction,timestamp) VALUES(?,?,?,?)").run("group@g.us", "synthetic", "in", 2000)
    logging.logMiss("123@c.us", "unanswered question", "synthetic")
    const mediaFile = path.join(root, "synthetic.pdf")
    fs.writeFileSync(mediaFile, "synthetic")
    const actualCommand = command.replaceAll("$MEDIA", mediaFile)
    let handled
    let replies
    if (source === "chat") {
        replies = []
        const message = { fromMe: true, from: "owner@c.us", to: "owner@c.us", reply: async text => { replies.push(text) } }
        handled = await admin.handleCommand(message, "owner@c.us", actualCommand)
    } else {
        const result = await admin.executeDashboardCommand(actualCommand)
        handled = result.handled
        replies = result.replies
    }
    const result = {
        handled, replies,
        settings: state.settings,
        knowledge: state.knowledge.entries,
        dbKnowledge: db.knowledgeDB.prepare("SELECT message,reply,uses FROM knowledge ORDER BY id").all(),
        calls,
        backupFiles: fs.readdirSync(config.PATHS.LOG_BACKUPS).sort(),
        audit: fs.readFileSync(config.PATHS.LOG_ADMIN, "utf8")
    }
    db.closeAllDatabases()
    db = null
    fs.writeFileSync(resultFile, JSON.stringify(result))
}
main().catch(err => {
    if (db) { try { db.closeAllDatabases() } catch { } }
    console.error(err)
    process.exit(1)
})
