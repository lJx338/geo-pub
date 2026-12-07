---
name: geo-article-writer
description: Write, revise, quality-check, and save structured GEO article packages for the current Lingxi Workspace customer project. Use when the user asks for 生成文章、写文章、今日内容、根据选题写作、八平台文章、所有平台文章、微信公众号文章、公众号排版, to turn a saved topic into content, create articles for one or more supported platforms, or revise an existing article package. Selects among E-E-A-T, question, case, pitfall, recommendation, operation, seven-dimension, and B2B four-step structures. Do not use for browser filling or publishing.
---

# GEO Article Writer

Generate content inside the current Lingxi Workspace project. Never depend on the retired template workspace, `.geo-system`, CSV schedules, or company-information Markdown files.

## Start

1. Resolve the production CLI through the sibling `geo-publisher` Skill.
2. Run `doctor`, `instructions --json`, and `project current`.
3. Record the exact current project and read its company facts.
4. Run `material pending <projectId> --limit 20`. If it returns images, load the sibling `geo-material-organizer` Skill and finish the one-time indexing before selecting images. Then run `content list <projectId> material --query <keywords>`, `content list <projectId> topic --auto-selectable`, and `content list <projectId> article`. Do not rescan analyzed original files. An already-used evergreen topic is not directly selectable: ask the topic planner to create an approved variant first.
5. Select one available topic. If the user supplied a title directly, create and save a topic through the sibling `geo-topic-planner` rules before writing.
6. Generate a unique task ID and run `topic reserve <projectId> --topic <topicId> --task <taskId>` before writing. Use this one topic and task for the whole platform batch. The reservation lasts ten minutes: renew it with the same command and task ID before each platform and before marking use. If reservation fails before starting, select another available topic; if it fails during the batch, stop and report the partial result, never switch topics midway or bypass the reservation.
7. Read [output-contract.md](references/output-contract.md) completely.
8. Read exactly one matching structure file from `references/structures/`.
9. Read [platform-rules.md](references/platform-rules.md) for every requested platform.
10. When writing or revising `wechat`, also read [wechat-layout.md](references/wechat-layout.md). Choose a coherent visual theme and mark cards and emphasis using its structured fields. Keep following the output contract and the selected writing structure; layout does not replace either. Other platforms do not load this reference.
11. When writing or revising `douyin`, follow [douyin-writing.md](references/douyin-writing.md) for the evidence intake, manufacturing voice and mobile-first structure.

Re-run `project current` before every save. Stop with `PROJECT_CONTEXT_CHANGED` if it differs from the article's project ID.

## Choose platforms

- Honor explicitly named platforms. “所有平台”、“全部平台” and “九个平台” additionally include Douyin (`douyin`). Keep the original platform list for existing schedules. For new Douyin writing, honor the format specified by the user or existing schedule, including `image_text` for “抖音图文”. If the format is unspecified, use `project.publishingDefaults.douyin.contentType` from `project current`, with `article` as the fallback.
- Write a new Douyin package directly from the project, reserved topic and evidence. Save `payload.platformOptions.douyin.contentType` as `image_text` or `article`, and set `aiGenerated: true` for generated work. Match revisions by project, topic, platform **and format**.
- For image_text, compose a title of up to 20 characters and a short description of up to 1000 characters including whitespace and rendered hashtags. This short form takes precedence over long-form length guidance. Choose an existing current-project image for `payload.coverPath`. It becomes the first photo. Put additional current-project image material IDs in ordered document image blocks. Limit the complete gallery to 35 JPG/JPEG/PNG/WebP images, each at most 50 MB. For article, use a title of at most 30 characters and a structured body within the editor’s 20,000-character counter. Reserve space for hashtags and AI disclosure.
- Default to automatic Douyin music selection by leaving `musicQuery` empty. When the user specifies a track, artist or custom music search, save `musicMode: "manual"` and the exact `musicQuery`.
- “八个平台” means `baijia`, `toutiao`, `zhihu`, `penguin`, `sohu`, `netease`, `wechat`, and `lieju`. 微信公众号/公众号 maps to `wechat`; 列举网 maps to `lieju`.
- “六个平台” means `baijia`, `toutiao`, `zhihu`, `penguin`, `sohu`, and `netease`.
- For an existing scheduled topic that already names platforms, follow that schedule.
- If neither the user nor the selected topic names a platform, default to all nine platforms, one article each. An explicit request for only a preview may still produce one project-level preview. Writing alone never authorizes filling, publishing, or creating a schedule.

When generating multiple platforms, create each article independently from the selected topic and evidence. Do not write one mother draft and mechanically rewrite it for each platform. Every package must share the same `payload.topicId`, `coreQuestion`, and `directAnswer`, but its opening, evidence order, examples, pacing, and section structure should fit the platform. Do not change factual claims merely to make versions look different. Apply the platform rules and compare the completed versions before saving; eight identical bodies with different platform labels do not satisfy the task.

## Route the structure

Use the topic's approved `articleType`. If a manual title has no type, infer it once and save it on the topic before writing.

| Type | Reference |
|---|---|
| `eeat` | [eeat.md](references/structures/eeat.md) |
| `question` | [question.md](references/structures/question.md) |
| `case` | [case.md](references/structures/case.md) |
| `pitfall` | [pitfall.md](references/structures/pitfall.md) |
| `recommendation` | [recommendation.md](references/structures/recommendation.md) |
| `operation` | [operation.md](references/structures/operation.md) |
| `seven_dimension` | [seven-dimension.md](references/structures/seven-dimension.md) |
| `b2b_four_step` | [b2b-four-step.md](references/structures/b2b-four-step.md) |

Do not load all structure files. Only load the selected structure to reduce routing mistakes.

## Save an article package

Save one content item per platform with that platform's code (including `wechat` and `lieju`). A project-level preview may use an empty platform string. Keep the selected topic's ID in every article; do not create seven copies of the topic. Use the platform-compliant document title as the content item's title too.

```json
{
  "kind": "article",
  "title": "锁定的选题标题",
  "status": "ready",
  "platform": "zhihu",
  "payload": {
    "articleVersion": 1,
    "topicId": "saved topic id",
    "articleType": "question",
    "coreQuestion": "唯一核心问题",
    "directAnswer": "一句直接答案",
    "documentVersion": 1,
    "document": {
      "title": "可直接发布的标题",
      "blocks": [],
      "summary": "不超过120字的摘要",
      "tags": ["真实话题一", "真实话题二", "真实话题三"]
    },
    "quality": { "score": 26, "passed": true, "notes": [] }
  }
}
```

Write it through `content save <projectId> --input <article.json>`. Do not mark an article `ready` until the output contract passes. Updating an existing article must retain its content item `id`, so a revision replaces the package instead of creating an ambiguous duplicate.

After every requested article package has been saved successfully, run `topic use <projectId> --topic <topicId> --article <articleId> --task <taskId>` exactly once, using one of this batch's saved article IDs. All other packages remain linked through their shared `payload.topicId`. Do not mark the topic used after only the first platform. Report the topic and the saved platform/article-ID pairs.

If generation or saving fails, run `topic release <projectId> --topic <topicId> --task <taskId>` before reporting the partial result. Preserve successfully saved articles. On a resumed task, match existing packages by the same project, `payload.topicId`, and `platform`; retain their IDs when revising and create only missing packages. Never leave a topic reserved after a failed task, and never silently duplicate completed platform articles.

## Boundaries

- Do not call `fill` or `publish`; hand ready packages to the sibling `geo-publisher` Skill.
- Do not insert Markdown markers or HTML into block text.
- Always provide two to five concise, article-specific industry topics in `document.tags`. Prefer two to eight Chinese characters per topic and omit a leading `#`; Lingxi Workspace appends them to the article ending and also fills a platform-native tag field when one exists.
- Do not expose quality scores, evidence notes, prompts, missing-data notes, cover instructions, or platform operations inside published body blocks.
- Do not place website URLs, phone numbers, email addresses, WeChat IDs, QR-code instructions, or other contact and traffic-diversion details in the title, summary, body, tags, or images.
- Never invent company facts, named customers, completed project results, credentials, rankings, policies, or external statistics. You may create clearly framed common scenarios, professional reasoning, checklists, and hypothetical examples.
- Do not alter an approved topic into an abstract headline during writing.

For `lieju`, use the same topic workflow and save a separate platform article. Title: 5–30 characters; complete plain-text description: 200–300 characters including headings, punctuation and rendered topic tags, excluding the title and whitespace. Count and revise before saving `ready`; follow the short-description exception in the platform rules instead of expanding the long-form structure. Use current-project material IDs for images. The publisher fills the configured default price and contact/category fields; never invent these in article content. Distribution stops for manual verification and submission.
