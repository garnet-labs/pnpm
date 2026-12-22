import { pathToFileURL } from "node:url";
import { hasCurrentMirror, isFinalizedRecordFor, selectEvidenceComment } from "./garnet-evidence-mirror.mjs";
export { isFinalizedRecordFor };

/**
 * Requests reviews again once a finalized Garnet Runtime Review record is bound
 * to the pull request head. Reviewers run on PR open, before the recorder has
 * finished; this step makes them run once more with the evidence present.
 * A finalized best-effort record still triggers reviews, and the mirror carries
 * the capture qualifier. A pending or absent record requests nothing.
 *
 * Contract: one request per reviewer per head, only after a
 * finalized record from a trusted author is bound to the exact head, only for
 * the reviewers listed in GARNET_REVIEWERS. Each sent request is recorded
 * independently. Nothing here judges
 * the pull request. Cursor Bugbot ignores `bugbot run` posted by a bot, so it
 * is requested through Cursor's Bugbot API with a repository secret.
 * Required environment: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA,
 * GARNET_REVIEWERS (comma-separated).
 * Optional environment: GITHUB_API_URL, CURSOR_API_KEY, CURSOR_API_URL.
 */
const SENT_RE = /^<!-- garnet:rereview-sent ([0-9a-f]{40}) ([a-z]+(?:,[a-z]+)*) -->$/m
/** The App edits its comment again seconds after finalizing; wait this long after the last edit. */
export const SETTLE_MS = 30_000

/** Mention-triggered reviewers: the exact comment line each one documents. */
export const MENTIONS = Object.freeze({
  coderabbit: "@coderabbitai review",
  greptile: "@greptileai",
  codex: "@codex review",
  qodo: "/agentic_review",
})

/** Reviewers requested through an API instead of a comment. */
export const API_REVIEWERS = Object.freeze(["copilot", "bugbot"])

const api = process.env.GITHUB_API_URL || "https://api.github.com"
const repo = process.env.GITHUB_REPOSITORY
const prNumber = process.env.PR_NUMBER
const headSha = process.env.HEAD_SHA

async function github(path, init = {}) {
  const res = await fetch(`${api}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.headers || {}),
    },
  })
  if (!res.ok) throw new Error(`${init.method || "GET"} ${path}: ${res.status} ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

async function listComments() {
  const all = []
  for (let page = 1; page <= 10; page += 1) {
    const batch = await github(`/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`)
    all.push(...batch)
    if (batch.length < 100) break
  }
  return all
}

/**
 * @param {string} list comma-separated reviewer names
 * @returns {string[]} known reviewers, in order, without duplicates
 */
export function parseReviewers(list) {
  const seen = new Set()
  for (const raw of String(list ?? "").split(",")) {
    const name = raw.trim().toLowerCase()
    if (name === "") continue
    if (name !== "devin" && !Object.hasOwn(MENTIONS, name) && !API_REVIEWERS.includes(name)) throw new Error(`unknown reviewer '${name}'`)
    seen.add(name)
  }
  return [...seen]
}

/**
 * @param {string} head 40-hex head sha
 * @returns {string}
 */
export function rereviewMarker(head) {
  return `<!-- garnet:rereview ${head} -->`
}

/**
 * @param {{user?: {login?: string}, body?: string}[]} comments
 * @param {string} head
 * @returns {boolean}
 */
export function alreadyRequestedFor(comments, head) {
  const marker = rereviewMarker(head)
  return comments.some((comment) => typeof comment?.body === "string" && comment.body.includes(marker))
}

function pendingReviewers(comments, head, reviewers) {
  const sent = new Set()
  for (const comment of comments) {
    if (comment?.user?.login !== "github-actions[bot]" || typeof comment.body !== "string") continue
    const receipt = SENT_RE.exec(comment.body)
    if (receipt !== null && receipt[1] === head) {
      for (const reviewer of receipt[2].split(",")) sent.add(reviewer)
    } else if (alreadyRequestedFor([comment], head)) {
      for (const reviewer of reviewers) {
        if (comment.body.split("\n").some((line) => line === MENTIONS[reviewer]
          || (reviewer === "greptile" && line === "@greptileai review"))) sent.add(reviewer)
      }
    }
  }
  return reviewers.filter((reviewer) => !sent.has(reviewer))
}

/**
 * Render the dispatch comment for this batch of sent requests.
 * @param {string[]} reviewers reviewers whose requests are being sent
 * @param {string} head
 * @param {{complete?: boolean, track?: boolean}} [outcome]
 * @returns {string}
 */
export function renderRequestComment(reviewers, head, { complete = true, track = false } = {}) {
  const lines = reviewers.filter((name) => name in MENTIONS).map((name) => MENTIONS[name])
  return [
    ...lines,
    ...(lines.length > 0 ? [""] : []),
    ...(complete ? [rereviewMarker(head)] : []),
    ...(track ? [`<!-- garnet:rereview-sent ${head} ${reviewers.join(",")} -->`] : []),
  ].join("\n")
}

async function requestCopilot(prUrl) {
  await github(`/repos/${repo}/pulls/${prNumber}/requested_reviewers`, {
    method: "POST",
    body: JSON.stringify({ reviewers: ["copilot-pull-request-reviewer[bot]"] }),
  })
  console.log(`requested Copilot code review on ${prUrl}`)
  return true
}

async function requestBugbot(prUrl) {
  const key = process.env.CURSOR_API_KEY
  if (typeof key !== "string" || key === "") {
    console.log("bugbot: CURSOR_API_KEY is not set; a Bugbot review was not requested (repository secret required).")
    return false
  }
  // Cursor reviews the pull request's current head; the caller checked it equals HEAD_SHA just before.
  const base = process.env.CURSOR_API_URL || "https://api.cursor.com"
  const res = await fetch(`${base}/bugbot/review`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prUrl }),
  })
  if (!res.ok) throw new Error(`bugbot: POST /bugbot/review: ${res.status}`)
  console.log(`requested Bugbot review on ${prUrl}`)
  return true
}

/** Request configured reviews once for a finalized, current-head App record. */
export async function main() {
  if (!process.env.GITHUB_TOKEN || !repo || !prNumber || !headSha) {
    throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER and HEAD_SHA are required")
  }
  const reviewers = parseReviewers(process.env.GARNET_REVIEWERS).filter((reviewer) => reviewer !== "devin")
  if (reviewers.length === 0) {
    console.log("GARNET_REVIEWERS is empty; nothing to request.")
    return
  }
  const pr = await github(`/repos/${repo}/pulls/${prNumber}`)
  if (pr.head?.sha !== headSha || pr.state !== "open" || pr.draft !== false) {
    console.log(`PR head moved (${pr.head?.sha?.slice(0, 7)} != ${headSha.slice(0, 7)}); not requesting reviews for a stale record.`)
    return
  }
  const comments = await listComments()
  if (pendingReviewers(comments, headSha, reviewers).length === 0) {
    console.log(`Reviews were already requested for head ${headSha.slice(0, 7)}; nothing to do.`)
    return
  }
  if (!comments.some((comment) => isFinalizedRecordFor(comment, headSha))) {
    console.log(`No finalized record bound to head ${headSha.slice(0, 7)}; reviews are not requested without evidence.`)
    return
  }
  const current = await github(`/repos/${repo}/pulls/${prNumber}`)
  if (current.head?.sha !== headSha || current.state !== "open" || current.draft !== false) {
    console.log(`PR head moved before requesting reviews (${current.head?.sha?.slice(0, 7)} != ${headSha.slice(0, 7)}); not requesting reviews for a stale record.`)
    return
  }
  let latestComments = await listComments()
  if (pendingReviewers(latestComments, headSha, reviewers).length === 0) {
    console.log(`Reviews were requested for head ${headSha.slice(0, 7)} by another run; nothing to do.`)
    return
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const wait = settleWaitMs((await listComments()).filter((comment) => isFinalizedRecordFor(comment, headSha)), Date.now())
    if (wait === 0) break
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
  const settled = await github(`/repos/${repo}/pulls/${prNumber}`)
  if (settled.head?.sha !== headSha || settled.state !== "open" || settled.draft !== false) {
    console.log(`PR head moved while waiting (${settled.head?.sha?.slice(0, 7)} != ${headSha.slice(0, 7)}); not requesting reviews for a stale record.`)
    return
  }
  latestComments = await listComments()
  const pending = pendingReviewers(latestComments, headSha, reviewers)
  if (pending.length === 0) {
    console.log(`Reviews were requested for head ${headSha.slice(0, 7)} by another run while waiting; nothing to do.`)
    return
  }
  const record = selectEvidenceComment(latestComments, headSha)
  if (record === null || !hasCurrentMirror(settled.body, record, headSha) || settleWaitMs([record], Date.now()) > 0) {
    console.log("The current head does not have a settled, inline mirror; reviews are not requested.")
    return
  }
  const checks = await github(`/repos/${repo}/commits/${headSha}/check-runs?check_name=Garnet%20record%20ready&app_id=1249875&per_page=100`)
  if (!(checks.check_runs ?? []).some((check) => check.name === "Garnet record ready" && check.head_sha === headSha
    && check.app?.id === 1249875 && check.status === "completed" && check.conclusion === "success")) return
  const dispatch = { copilot: requestCopilot, bugbot: requestBugbot }
  const sent = []
  const errors = []
  for (const reviewer of pending) {
    const latest = await github(`/repos/${repo}/pulls/${prNumber}`)
    if (latest.head?.sha !== headSha || latest.state !== "open" || latest.draft !== false
      || !hasCurrentMirror(latest.body, record, headSha)) break
    try {
      if (!(reviewer in MENTIONS) && !await dispatch[reviewer](pr.html_url)) continue
      const body = renderRequestComment([reviewer], headSha, { track: true })
      await github(`/repos/${repo}/issues/${prNumber}/comments`, { method: "POST", body: JSON.stringify({ body }) })
      sent.push(reviewer)
    } catch (error) {
      errors.push(error)
      console.error(`${reviewer}: request failed: ${error.message}`)
    }
  }
  if (sent.length > 0) {
    console.log(`sent re-review requests for head ${headSha.slice(0, 7)}: ${sent.join(", ")}`)
  }
  if (errors.length > 0) throw new AggregateError(errors, "One or more re-review requests failed")
}

/**
 * Milliseconds to wait before the head's finalized record has gone SETTLE_MS without an edit.
 * @param {{updated_at?: string, created_at?: string}[]} records finalized records bound to the head
 * @param {number} now epoch ms
 * @returns {number}
 */
export function settleWaitMs(records, now) {
  const last = Math.max(...records.map((c) => Date.parse(c?.updated_at ?? c?.created_at ?? "") || 0), 0)
  return Math.max(0, last + SETTLE_MS - now)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
