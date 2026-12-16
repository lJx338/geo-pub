package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode"
)

const (
	defaultTimeout  = 15 * time.Second
	platformTimeout = 150 * time.Second
	publishTimeout  = 4 * time.Minute
	maxResponseSize = 5 * 1024 * 1024
)

var version = "1.0.25"
var buildMode = "production"

var platforms = map[string]bool{
	"baijia": true, "toutiao": true, "zhihu": true,
	"penguin": true, "sohu": true, "netease": true, "wechat": true, "lieju": true, "douyin": true,
}

type controlRequest struct {
	ID              string          `json:"id"`
	Token           string          `json:"token"`
	Action          string          `json:"action"`
	Platform        string          `json:"platform,omitempty"`
	ProjectID       string          `json:"projectId,omitempty"`
	Project         json.RawMessage `json:"project,omitempty"`
	Item            json.RawMessage `json:"item,omitempty"`
	Kind            string          `json:"kind,omitempty"`
	Filter          map[string]any  `json:"filter,omitempty"`
	TopicID         string          `json:"topicId,omitempty"`
	TaskID          string          `json:"taskId,omitempty"`
	ArticleID       string          `json:"articleId,omitempty"`
	MaterialID      string          `json:"materialId,omitempty"`
	SourcePath      string          `json:"sourcePath,omitempty"`
	Analysis        json.RawMessage `json:"analysis,omitempty"`
	Limit           int             `json:"limit,omitempty"`
	TTLMS           int             `json:"ttlMs,omitempty"`
	Document        articleDocument `json:"document,omitempty"`
	CoverPath       string          `json:"coverPath"`
	ConfirmPublish  bool            `json:"confirmPublish,omitempty"`
	PlatformOptions platformOptions `json:"platformOptions,omitempty"`
}

type controlResponse struct {
	ID    string          `json:"id"`
	OK    bool            `json:"ok"`
	Data  json.RawMessage `json:"data,omitempty"`
	Error *struct {
		Code    string          `json:"code"`
		Message string          `json:"message"`
		Details json.RawMessage `json:"details,omitempty"`
	} `json:"error,omitempty"`
}

type fillInput struct {
	ProjectID       string          `json:"projectId"`
	Platform        string          `json:"platform"`
	Document        articleDocument `json:"document"`
	CoverPath       string          `json:"coverPath"`
	ConfirmPublish  bool            `json:"confirmPublish,omitempty"`
	PlatformOptions platformOptions `json:"platformOptions,omitempty"`
}

type douyinOptions struct {
	ContentType string `json:"contentType"`
	MusicMode   string `json:"musicMode,omitempty"`
	MusicQuery  string `json:"musicQuery,omitempty"`
	AIGenerated *bool  `json:"aiGenerated,omitempty"`
}

type platformOptions struct {
	Penguin *penguinOptions `json:"penguin,omitempty"`
	Douyin  *douyinOptions  `json:"douyin,omitempty"`
	Lieju   *liejuOptions   `json:"lieju,omitempty"`
	Baijia  *baijiaOptions  `json:"baijia,omitempty"`
	Wechat  *wechatOptions  `json:"wechat,omitempty"`
}

type penguinOptions struct {
	ImageAIDeclaration string `json:"imageAiDeclaration"`
}

type liejuOptions struct {
	CityID        *string           `json:"cityId,omitempty"`
	CategoryID    *string           `json:"categoryId,omitempty"`
	DistrictID    *string           `json:"districtId,omitempty"`
	SubcategoryID *string           `json:"subcategoryId,omitempty"`
	Company       *string           `json:"company,omitempty"`
	Phone         *string           `json:"phone,omitempty"`
	Contact       *string           `json:"contact,omitempty"`
	Price         *string           `json:"price,omitempty"`
	ExtraFields   map[string]string `json:"extraFields,omitempty"`
}

type wechatOptions struct {
	Title         *string `json:"title,omitempty"`
	Author        *string `json:"author,omitempty"`
	ExpectedAppID *string `json:"expectedAppId,omitempty"`
}

type baijiaOptions struct {
	SmartCreation  []string `json:"smartCreation,omitempty"`
	Declarations   []string `json:"declarations,omitempty"`
	SourceDate     string   `json:"sourceDate,omitempty"`
	SourceLocation string   `json:"sourceLocation,omitempty"`
}

type articleDocument struct {
	Title        string         `json:"title"`
	Blocks       []articleBlock `json:"blocks"`
	Summary      string         `json:"summary,omitempty"`
	Tags         []string       `json:"tags,omitempty"`
	WechatLayout *wechatLayout  `json:"wechatLayout,omitempty"`
}

type wechatLayout struct {
	Version          *int     `json:"version,omitempty"`
	Theme            string   `json:"theme"`
	FontSize         *int     `json:"fontSize,omitempty"`
	LineHeight       *float64 `json:"lineHeight,omitempty"`
	ParagraphSpacing *int     `json:"paragraphSpacing,omitempty"`
	Header           *bool    `json:"header,omitempty"`
	Eyebrow          string   `json:"eyebrow,omitempty"`
}

type articleCard struct {
	Kind  string `json:"kind"`
	Label string `json:"label,omitempty"`
}

type articleEmphasis struct {
	Text  string `json:"text"`
	Style string `json:"style"`
}

type articleBlock struct {
	Type       string            `json:"type"`
	Level      int               `json:"level,omitempty"`
	Text       string            `json:"text,omitempty"`
	Ordered    bool              `json:"ordered,omitempty"`
	Items      []string          `json:"items,omitempty"`
	Src        string            `json:"src,omitempty"`
	MaterialID string            `json:"materialId,omitempty"`
	Alt        string            `json:"alt,omitempty"`
	Caption    string            `json:"caption,omitempty"`
	Card       *articleCard      `json:"card,omitempty"`
	Emphasis   []articleEmphasis `json:"emphasis,omitempty"`
}

type cliOutput struct {
	OK         bool            `json:"ok"`
	Command    string          `json:"command,omitempty"`
	Version    string          `json:"version,omitempty"`
	Profile    string          `json:"profile,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	Code       string          `json:"code,omitempty"`
	Message    string          `json:"message,omitempty"`
	Suggestion string          `json:"suggestion,omitempty"`
	Details    json.RawMessage `json:"details,omitempty"`
}

type cliError struct {
	code       string
	message    string
	suggestion string
	details    json.RawMessage
}

func (e *cliError) Error() string { return e.message }

func main() {
	command, response, err := run(os.Args[1:])
	if err != nil {
		failure := cliOutput{OK: false, Command: command, Version: version, Profile: cliProfile(), Code: "GEO_CLI_FAILED", Message: err.Error()}
		var typed *cliError
		if errors.As(err, &typed) {
			failure.Code = typed.code
			failure.Suggestion = typed.suggestion
			failure.Details = typed.details
		}
		writeJSON(os.Stderr, failure)
		os.Exit(1)
	}
	writeJSON(os.Stdout, cliOutput{OK: true, Command: command, Version: version, Profile: cliProfile(), Data: response})
}

func run(args []string) (string, json.RawMessage, error) {
	command := "status"
	if len(args) > 0 {
		command = args[0]
		args = args[1:]
	}
	if !isDevelopmentBuild() && !productionCommands[command] {
		return command, nil, &cliError{
			code:       "COMMAND_NOT_EXPOSED",
			message:    "此命令仅在 Lingxi Workspace 开发工具中可用，不向 WorkBuddy 生产 CLI 暴露",
			suggestion: "请使用 Lingxi Workspace 桌面端界面完成项目管理或开发诊断",
		}
	}

	switch command {
	case "version", "--version", "-v":
		return "version", mustJSON(map[string]string{"version": version}), nil
	case "discover":
		return command, readDiscovery(), nil
	case "instructions":
		return command, instructions(), nil
	case "schema":
		return command, commandSchema(), nil
	case "platforms":
		return command, platformOverview(), nil
	case "start":
		if os.Getenv("GEO_PUBLISHER_MAS") == "1" {
			return call(command, controlRequest{Action: "app.show"}, defaultTimeout)
		}
		if err := startDesktop(); err != nil {
			return command, nil, err
		}
		response, err := waitForDesktop(30 * time.Second)
		if err != nil {
			return command, response, err
		}
		// `start` is the explicit "open Lingxi Workspace" command. The previous
		// implementation launched with --background, which left a new desktop
		// hidden and made an existing minimized instance ignore the
		// second-instance event. Ask the already-ready desktop to show itself so
		// both cases restore the window before WorkBuddy starts filling pages.
		return call(command, controlRequest{Action: "app.show"}, defaultTimeout)
	case "status":
		return call(command, controlRequest{Action: "status"}, defaultTimeout)
	case "projects":
		return call(command, controlRequest{Action: "project.list"}, defaultTimeout)
	case "project":
		return runProject(args)
	case "show":
		return call(command, controlRequest{Action: "app.show"}, defaultTimeout)
	case "open", "login", "inspect":
		if len(args) != 1 || !platforms[args[0]] {
			return command, nil, usageError("平台必须是 baijia、toutiao、zhihu、penguin、sohu、netease、wechat、lieju 或 douyin")
		}
		action := "platform.open"
		if command == "inspect" {
			action = "platform.inspect"
		}
		// Platform pages, especially NetEase on Windows, can legitimately take well
		// over 15 seconds to finish a cold load. Keep the short timeout for status
		// calls, but do not turn a slow page into a misleading connection failure.
		return call(command, controlRequest{Action: action, Platform: args[0]}, platformTimeout)
	case "validate", "fill", "publish":
		input, err := readFillInput(args, os.Stdin)
		if err != nil {
			return command, nil, err
		}
		if command == "publish" && input.Platform == "lieju" {
			return command, nil, &cliError{code: "LIEJU_MANUAL_ONLY", message: "列举网仅支持自动填充", suggestion: "使用 fill；滑块验证和提交发布必须由用户手动完成"}
		}
		if command == "publish" && input.Platform == "wechat" {
			return command, nil, &cliError{code: "WECHAT_DRAFT_ONLY", message: "微信公众号目前仅支持保存草稿", suggestion: "使用 fill 保存并读回草稿；正式发表请在公众号后台操作"}
		}
		if err := validateFill(input); err != nil {
			return command, nil, err
		}
		if command == "validate" {
			return command, mustJSON(map[string]any{
				"valid": true, "projectId": input.ProjectID, "platform": input.Platform, "title": effectiveTitle(input),
				"titleLength": len([]rune(effectiveTitle(input))), "blockCount": len(input.Document.Blocks),
				"topicsRequired":   input.Platform == "zhihu",
				"coverRequired":    requiresCover(input.Platform),
				"draftOnly":        input.Platform == "wechat",
				"manualSubmitOnly": input.Platform == "lieju",
			}), nil
		}
		if command == "publish" && !input.ConfirmPublish {
			return command, nil, usageError("真实发布必须在 JSON 中显式设置 confirmPublish=true")
		}
		action := "draft.fill"
		if command == "publish" {
			action = "draft.publish"
		}
		timeout := publishTimeout
		if input.Platform == "netease" {
			// Keep the CLI connected while the desktop waits for native image uploads.
			timeout = 16 * time.Minute
		}
		return call(command, controlRequest{
			Action: action, ProjectID: input.ProjectID, Platform: input.Platform, Document: input.Document,
			CoverPath: input.CoverPath, ConfirmPublish: input.ConfirmPublish, PlatformOptions: input.PlatformOptions,
		}, timeout)
	case "doctor":
		return command, doctor(), nil
	case "content":
		return runContent(args)
	case "material":
		return runMaterial(args)
	case "topic":
		return runTopic(args)
	default:
		if !isDevelopmentBuild() {
			return command, nil, usageError("命令：doctor | project current|create|update | content list|save|import-material | material pending|get|analyze | topic reserve|release|use|variant | instructions --json | schema --json | start | status | login <platform> | inspect <platform> | validate/fill/publish [--input file.json] | version")
		}
		return command, nil, usageError("命令：discover | doctor | projects | project current|select|create|update|archive | content list|save|import-material | topic reserve|release|use|variant | instructions --json | schema --json | platforms | start | status | show | open <platform> | login <platform> | inspect <platform> | validate/fill/publish [--input file.json] | version")
	}
}

var productionCommands = map[string]bool{
	"version": true, "--version": true, "-v": true,
	"doctor": true, "instructions": true, "schema": true,
	"start": true, "status": true, "project": true, "content": true, "material": true,
	"topic": true,
	"login": true, "inspect": true, "validate": true, "fill": true, "publish": true,
}

func runMaterial(args []string) (string, json.RawMessage, error) {
	if len(args) < 2 {
		return "material", nil, usageError("素材命令：material pending <projectId> [--limit 20] | material get <projectId> --material <materialId> | material analyze <projectId> --material <materialId> --input <analysis.json>")
	}
	subcommand, projectID := args[0], args[1]
	flags := flag.NewFlagSet("material "+subcommand, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	materialID := flags.String("material", "", "material id")
	inputPath := flags.String("input", "", "analysis JSON")
	limit := flags.Int("limit", 20, "pending image limit")
	if err := flags.Parse(args[2:]); err != nil {
		return "material." + subcommand, nil, usageError("素材参数格式错误")
	}
	switch subcommand {
	case "pending":
		if *limit < 1 || *limit > 50 {
			return "material.pending", nil, usageError("--limit 必须在 1 到 50 之间")
		}
		return call("material.pending", controlRequest{Action: "material.pending", ProjectID: projectID, Limit: *limit}, defaultTimeout)
	case "get":
		if *materialID == "" {
			return "material.get", nil, usageError("请使用 --material <materialId>")
		}
		return call("material.get", controlRequest{Action: "material.get", ProjectID: projectID, MaterialID: *materialID}, defaultTimeout)
	case "analyze":
		if *materialID == "" || *inputPath == "" {
			return "material.analyze", nil, usageError("请使用 --material <materialId> --input <analysis.json>")
		}
		data, err := os.ReadFile(*inputPath)
		if err != nil {
			return "material.analyze", nil, &cliError{code: "INPUT_READ_FAILED", message: err.Error(), suggestion: "检查图片分析 JSON 文件路径"}
		}
		var analysis map[string]any
		if err := json.Unmarshal(data, &analysis); err != nil {
			return "material.analyze", nil, usageError("图片分析结果必须是有效 JSON 对象")
		}
		return call("material.analyze", controlRequest{Action: "material.analyze", ProjectID: projectID, MaterialID: *materialID, Analysis: data}, defaultTimeout)
	default:
		return "material", nil, usageError("素材命令：material pending|get|analyze <projectId> ...")
	}
}

func isDevelopmentBuild() bool { return buildMode == "development" }

func cliProfile() string {
	if isDevelopmentBuild() {
		return "development"
	}
	return "production"
}

func runContent(args []string) (string, json.RawMessage, error) {
	if len(args) == 0 {
		return "content", nil, usageError("内容命令：content list <projectId> [kind] [--status <status>] [--category <category>] [--query <text>] | content save <projectId> --input <file.json> | content import-material <projectId> --path <file>")
	}
	subcommand := args[0]
	switch subcommand {
	case "list":
		if len(args) < 2 {
			return "content.list", nil, usageError("请提供 projectId")
		}
		request := controlRequest{Action: "content.list", ProjectID: args[1]}
		remaining := args[2:]
		if len(remaining) > 0 && !strings.HasPrefix(remaining[0], "--") {
			request.Kind = remaining[0]
			remaining = remaining[1:]
		}
		flags := flag.NewFlagSet("content list", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		status := flags.String("status", "", "status")
		category := flags.String("category", "", "category")
		reusePolicy := flags.String("reuse-policy", "", "reuse policy")
		query := flags.String("query", "", "query")
		auto := flags.Bool("auto-selectable", false, "auto selectable")
		if err := flags.Parse(remaining); err != nil {
			return "content.list", nil, usageError("筛选参数格式错误")
		}
		request.Filter = map[string]any{}
		if *status != "" {
			request.Filter["status"] = *status
		}
		if *category != "" {
			request.Filter["category"] = *category
		}
		if *reusePolicy != "" {
			request.Filter["reusePolicy"] = *reusePolicy
		}
		if *query != "" {
			request.Filter["query"] = *query
		}
		if *auto {
			request.Filter["autoSelectable"] = true
		}
		return call("content.list", request, defaultTimeout)
	case "save":
		if len(args) < 3 {
			return "content.save", nil, usageError("请使用 content save <projectId> --input <file.json>")
		}
		flags := flag.NewFlagSet("content save", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		inputPath := flags.String("input", "", "content JSON")
		if err := flags.Parse(args[2:]); err != nil || *inputPath == "" {
			return "content.save", nil, usageError("请使用 --input <内容.json>")
		}
		data, err := os.ReadFile(*inputPath)
		if err != nil {
			return "content.save", nil, &cliError{code: "INPUT_READ_FAILED", message: err.Error(), suggestion: "检查内容 JSON 文件路径"}
		}
		var item map[string]any
		if err := json.Unmarshal(data, &item); err != nil {
			return "content.save", nil, usageError("内容必须是有效 JSON 对象")
		}
		return call("content.save", controlRequest{Action: "content.save", ProjectID: args[1], Item: data}, defaultTimeout)
	case "import-material":
		if len(args) < 2 {
			return "content.import-material", nil, usageError("请提供 projectId")
		}
		flags := flag.NewFlagSet("content import-material", flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		path := flags.String("path", "", "source path")
		title := flags.String("title", "", "title")
		category := flags.String("category", "", "category")
		if err := flags.Parse(args[2:]); err != nil || *path == "" {
			return "content.import-material", nil, usageError("请使用 --path <素材文件>")
		}
		item := map[string]any{}
		if *title != "" {
			item["title"] = *title
		}
		if *category != "" {
			item["category"] = *category
		}
		return call("content.import-material", controlRequest{Action: "content.import-material", ProjectID: args[1], SourcePath: *path, Item: mustJSON(item)}, defaultTimeout)
	default:
		return "content", nil, usageError("内容命令：content list <projectId> [kind] [--status <status>] | content save <projectId> --input <file.json> | content import-material <projectId> --path <file>")
	}
}

func runTopic(args []string) (string, json.RawMessage, error) {
	if len(args) < 2 {
		return "topic", nil, usageError("选题命令：topic reserve|release|use|variant <projectId> ...")
	}
	subcommand, projectID := args[0], args[1]
	flags := flag.NewFlagSet("topic "+subcommand, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	topicID := flags.String("topic", "", "topic id")
	taskID := flags.String("task", "", "task id")
	articleID := flags.String("article", "", "article id")
	inputPath := flags.String("input", "", "topic JSON")
	if err := flags.Parse(args[2:]); err != nil || *topicID == "" {
		return "topic." + subcommand, nil, usageError("请使用 --topic <topicId>")
	}
	switch subcommand {
	case "reserve":
		if *taskID == "" {
			return "topic.reserve", nil, usageError("请使用 --task <taskId>")
		}
		return call("topic.reserve", controlRequest{Action: "topic.reserve", ProjectID: projectID, TopicID: *topicID, TaskID: *taskID}, defaultTimeout)
	case "release":
		return call("topic.release", controlRequest{Action: "topic.release", ProjectID: projectID, TopicID: *topicID, TaskID: *taskID}, defaultTimeout)
	case "use":
		if *articleID == "" {
			return "topic.use", nil, usageError("请使用 --article <articleId>")
		}
		return call("topic.use", controlRequest{Action: "topic.use", ProjectID: projectID, TopicID: *topicID, ArticleID: *articleID, TaskID: *taskID}, defaultTimeout)
	case "variant":
		if *inputPath == "" {
			return "topic.variant", nil, usageError("请使用 --input <topic.json>")
		}
		data, err := os.ReadFile(*inputPath)
		if err != nil {
			return "topic.variant", nil, &cliError{code: "INPUT_READ_FAILED", message: err.Error(), suggestion: "检查选题 JSON 文件路径"}
		}
		return call("topic.variant", controlRequest{Action: "topic.variant", ProjectID: projectID, TopicID: *topicID, Item: data}, defaultTimeout)
	default:
		return "topic", nil, usageError("选题命令：topic reserve|release|use|variant <projectId> --topic <topicId> ...")
	}
}

func runProject(args []string) (string, json.RawMessage, error) {
	if len(args) == 0 {
		if !isDevelopmentBuild() {
			return "project", nil, usageError("项目命令：project list | current | select <projectId> | create --input <file.json> | update <projectId> --input <file.json>")
		}
		return "project", nil, usageError("项目命令：project current | select <projectId> | create/import --input <file.json> | update <projectId> --input <file.json> | export <projectId> --output <file.json> | archive <projectId>")
	}
	subcommand := args[0]
	if !isDevelopmentBuild() && subcommand != "list" && subcommand != "current" && subcommand != "select" && subcommand != "create" && subcommand != "update" {
		return "project." + subcommand, nil, &cliError{
			code:       "COMMAND_NOT_EXPOSED",
			message:    "生产 CLI 只允许创建客户项目，或读取、更新当前客户项目",
			suggestion: "请在 Lingxi Workspace 桌面端管理客户项目",
		}
	}
	switch subcommand {
	case "list":
		_, data, err := call("project.list", controlRequest{Action: "project.list"}, defaultTimeout)
		return "project.list", data, err
	case "current":
		_, data, err := call("project.current", controlRequest{Action: "project.current"}, defaultTimeout)
		return "project.current", data, err
	case "select", "archive":
		if len(args) != 2 {
			return "project." + subcommand, nil, usageError("请提供 projectId")
		}
		action := "project.select"
		if subcommand == "archive" {
			action = "project.archive"
		}
		_, data, err := call("project."+subcommand, controlRequest{Action: action, ProjectID: args[1]}, defaultTimeout)
		return "project." + subcommand, data, err
	case "export":
		if len(args) != 4 || args[2] != "--output" {
			return "project.export", nil, usageError("请使用 project export <projectId> --output <file.json>")
		}
		_, data, err := call("project.get", controlRequest{Action: "project.get", ProjectID: args[1]}, defaultTimeout)
		if err != nil {
			return "project.export", nil, err
		}
		var result struct {
			Project json.RawMessage `json:"project"`
		}
		if json.Unmarshal(data, &result) != nil || len(result.Project) == 0 || string(result.Project) == "null" {
			return "project.export", nil, &cliError{code: "PROJECT_NOT_FOUND", message: "找不到客户项目", suggestion: "运行 geo-publisher projects 查看可用项目"}
		}
		if err := os.WriteFile(args[3], append(result.Project, '\n'), 0o600); err != nil {
			return "project.export", nil, &cliError{code: "PROJECT_EXPORT_FAILED", message: err.Error(), suggestion: "检查导出目录是否可写"}
		}
		return "project.export", mustJSON(map[string]any{"output": args[3]}), nil
	case "create", "import", "update":
		projectID, remaining := "", args[1:]
		if subcommand == "update" {
			if len(remaining) < 1 {
				return "project.update", nil, usageError("请提供 projectId")
			}
			projectID, remaining = remaining[0], remaining[1:]
		}
		flags := flag.NewFlagSet("project "+subcommand, flag.ContinueOnError)
		flags.SetOutput(io.Discard)
		inputPath := flags.String("input", "", "JSON project file")
		if err := flags.Parse(remaining); err != nil || *inputPath == "" {
			return "project." + subcommand, nil, usageError("请使用 --input <项目资料.json>")
		}
		data, err := os.ReadFile(*inputPath)
		if err != nil {
			return "project." + subcommand, nil, &cliError{code: "INPUT_READ_FAILED", message: err.Error(), suggestion: "检查项目资料 JSON 文件路径"}
		}
		var project map[string]any
		if err := json.Unmarshal(data, &project); err != nil {
			return "project." + subcommand, nil, usageError("项目资料必须是有效 JSON 对象")
		}
		if subcommand == "create" && !isDevelopmentBuild() {
			confirmed, _ := project["confirmCreate"].(bool)
			if !confirmed {
				return "project.create", nil, &cliError{
					code:       "PROJECT_CREATE_CONFIRMATION_REQUIRED",
					message:    "创建客户项目需要用户明确确认",
					suggestion: "先向用户展示项目名称和公司资料摘要；用户确认后，在输入 JSON 中设置 confirmCreate=true",
				}
			}
			delete(project, "confirmCreate")
			name, _ := project["name"].(string)
			if strings.TrimSpace(name) == "" {
				return "project.create", nil, usageError("创建客户项目必须提供非空 name")
			}
			data = mustJSON(project)
		}
		action := "project.create"
		if subcommand == "update" {
			action = "project.update"
		}
		_, result, err := call("project."+subcommand, controlRequest{Action: action, ProjectID: projectID, Project: data}, defaultTimeout)
		return "project." + subcommand, result, err
	default:
		return "project", nil, usageError("项目命令：project current | select <projectId> | create/import --input <file.json> | update <projectId> --input <file.json> | export <projectId> --output <file.json> | archive <projectId>")
	}
}

func call(command string, request controlRequest, timeout time.Duration) (string, json.RawMessage, error) {
	response, err := send(request, timeout)
	if err != nil {
		var typed *cliError
		if errors.As(err, &typed) && typed.code == "CONTROL_READ_TIMEOUT" && (command == "fill" || command == "publish") {
			return command, nil, &cliError{
				code:       typed.code,
				message:    fmt.Sprintf("桌面端 %d 分钟内尚未返回结果，网络可能过慢，原任务也可能仍在执行", int(timeout/time.Minute)),
				suggestion: "先检查网络，不要立即重复发布；运行 geo-publisher status，待 busy=false 后再 inspect 对应平台",
			}
		}
		return command, nil, err
	}
	return command, response, nil
}

func send(request controlRequest, timeout time.Duration) (json.RawMessage, error) {
	token, err := readToken()
	if err != nil {
		return nil, err
	}
	request.ID = randomID()
	request.Token = token

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	connection, err := dialControl(ctx, controlEndpoint())
	if err != nil {
		return nil, &cliError{
			code: "DESKTOP_NOT_RUNNING", message: "无法连接 Lingxi Workspace 桌面端：" + err.Error(),
			suggestion: "先打开 Lingxi Workspace，或运行 geo-publisher start",
		}
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(timeout))
	payload, _ := json.Marshal(request)
	if _, err := connection.Write(append(payload, '\n')); err != nil {
		return nil, &cliError{code: "CONTROL_WRITE_FAILED", message: err.Error(), suggestion: "确认桌面端仍在运行后重试"}
	}

	reader := bufio.NewReader(io.LimitReader(connection, maxResponseSize+1))
	line, err := reader.ReadBytes('\n')
	if err != nil {
		var networkError net.Error
		if errors.As(err, &networkError) && networkError.Timeout() {
			return nil, &cliError{
				code:       "CONTROL_READ_TIMEOUT",
				message:    "桌面端在当前命令的等待时间内尚未返回，网络可能过慢",
				suggestion: "先检查网络，再确认桌面端当前状态",
			}
		}
		return nil, &cliError{code: "CONTROL_READ_FAILED", message: err.Error(), suggestion: "检查桌面端日志后重试"}
	}
	if len(line) > maxResponseSize {
		return nil, &cliError{code: "CONTROL_RESPONSE_TOO_LARGE", message: "桌面端响应超过 5MB"}
	}
	var response controlResponse
	if err := json.Unmarshal(line, &response); err != nil {
		return nil, &cliError{code: "INVALID_CONTROL_RESPONSE", message: "桌面端返回了无法解析的数据：" + err.Error()}
	}
	if !response.OK {
		if response.Error == nil {
			return nil, &cliError{code: "CONTROL_REQUEST_FAILED", message: "桌面端请求失败，但未返回错误详情"}
		}
		return nil, &cliError{
			code: response.Error.Code, message: response.Error.Message,
			suggestion: suggestionFor(response.Error.Code), details: response.Error.Details,
		}
	}
	return response.Data, nil
}

func readFillInput(args []string, stdin io.Reader) (fillInput, error) {
	flags := flag.NewFlagSet("fill", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	inputPath := flags.String("input", "", "JSON request file")
	if err := flags.Parse(args); err != nil {
		return fillInput{}, usageError("validate/fill/publish 仅支持 --input <file.json>；不传时从 stdin 读取 JSON")
	}
	var data []byte
	var err error
	if *inputPath != "" {
		data, err = os.ReadFile(*inputPath)
	} else {
		data, err = io.ReadAll(io.LimitReader(stdin, maxResponseSize+1))
	}
	if err != nil {
		return fillInput{}, &cliError{code: "INPUT_READ_FAILED", message: err.Error(), suggestion: "检查 JSON 文件路径和读取权限"}
	}
	if len(data) == 0 {
		return fillInput{}, usageError("请通过 stdin 传入 JSON，或使用 --input <file.json>")
	}
	if len(data) > maxResponseSize {
		return fillInput{}, &cliError{code: "INPUT_TOO_LARGE", message: "输入超过 5MB"}
	}
	var input fillInput
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		return fillInput{}, &cliError{code: "INVALID_INPUT_JSON", message: err.Error(), suggestion: "字段应为 projectId、platform、document、coverPath（除列举网外必填）、confirmPublish（publish 必须为 true）、platformOptions（仅明确覆盖单次发布时使用）"}
	}
	if input.Document.Tags == nil {
		input.Document.Tags = []string{}
	}
	return input, nil
}

func requiresCover(platform string) bool {
	return platform != "lieju"
}

func effectiveTitle(input fillInput) string {
	if input.Platform == "wechat" && input.PlatformOptions.Wechat != nil && input.PlatformOptions.Wechat.Title != nil {
		return strings.TrimSpace(*input.PlatformOptions.Wechat.Title)
	}
	return strings.TrimSpace(input.Document.Title)
}

func validateFill(input fillInput) error {
	if len(strings.TrimSpace(input.ProjectID)) != 36 {
		return usageError("projectId 必须来自 geo-publisher project current")
	}
	if !platforms[input.Platform] {
		return usageError("fill 支持 platform=baijia、toutiao、zhihu、penguin、sohu、netease、wechat、lieju 或 douyin")
	}
	if options := input.PlatformOptions.Penguin; options != nil {
		if input.Platform != "penguin" || (options.ImageAIDeclaration != "all" && options.ImageAIDeclaration != "none") {
			return usageError("platformOptions.penguin.imageAiDeclaration 仅用于企鹅号，须根据素材来源明确指定 all 或 none")
		}
	}
	if input.Platform == "lieju" && (len([]rune(input.Document.Title)) < 5 || len([]rune(input.Document.Title)) > 30) {
		return usageError("列举网标题必须为 5～30 字")
	}
	if input.Platform == "douyin" {
		options := input.PlatformOptions.Douyin
		if options == nil || (options.ContentType != "image_text" && options.ContentType != "article") {
			return usageError("抖音须指定 platformOptions.douyin.contentType 为 image_text 或 article")
		}
		if options.MusicMode != "" && options.MusicMode != "auto" && options.MusicMode != "manual" {
			return usageError("抖音 musicMode 须为 auto 或 manual")
		}
		if len([]rune(options.MusicQuery)) > 80 {
			return usageError("musicQuery 最多 80 字")
		}
		if options.ContentType == "article" && len([]rune(strings.TrimSpace(input.Document.Title))) > 30 {
			return usageError("抖音文章标题最多 30 字")
		}
		if options.ContentType == "image_text" {
			if len([]rune(strings.TrimSpace(input.Document.Title))) > 20 {
				return usageError("抖音图文标题最多 20 字")
			}
			if err := validateDouyinPhotos(input.Document); err != nil {
				return err
			}
		}
	} else if input.PlatformOptions.Douyin != nil {
		return usageError("platformOptions.douyin 只能用于抖音")
	}
	if options := input.PlatformOptions.Lieju; options != nil {
		if input.Platform != "lieju" {
			return usageError("platformOptions.lieju 只能用于列举网")
		}
		if options.Price != nil && !regexp.MustCompile(`^[1-9][0-9]{0,11}$`).MatchString(*options.Price) {
			return usageError("列举网单价必须为正整数")
		}
		for _, id := range []*string{options.CityID, options.CategoryID, options.DistrictID} {
			if id != nil && !regexp.MustCompile(`^[0-9]*$`).MatchString(*id) {
				return usageError("列举网地区和分类 ID 必须为数字")
			}
		}
	}
	if options := input.PlatformOptions.Wechat; options != nil {
		if input.Platform != "wechat" {
			return usageError("platformOptions.wechat 只能用于微信公众号草稿")
		}
		if options.Author != nil && len([]rune(strings.TrimSpace(*options.Author))) > 16 {
			return usageError("公众号作者最多 16 个字符")
		}
		if options.ExpectedAppID != nil && !regexp.MustCompile(`^wx[a-zA-Z0-9]{16}$`).MatchString(*options.ExpectedAppID) {
			return usageError("platformOptions.wechat.expectedAppId 格式不正确")
		}
	}
	if input.PlatformOptions.Baijia != nil {
		if input.Platform != "baijia" {
			return usageError("platformOptions.baijia 只能用于百家号单次填充或发布")
		}
		options := input.PlatformOptions.Baijia
		validateOptions := func(values []string, allowed map[string]bool, label string) error {
			seen := map[string]bool{}
			for _, value := range values {
				if !allowed[value] || seen[value] {
					return usageError(fmt.Sprintf("百家号%s包含无效或重复选项：%s", label, value))
				}
				seen[value] = true
			}
			return nil
		}
		if err := validateOptions(options.SmartCreation, map[string]bool{"autoPodcast": true, "convertToDynamic": true}, "智能创作"); err != nil {
			return err
		}
		if err := validateOptions(options.Declarations, map[string]bool{"aiGenerated": true, "source": true}, "创作声明"); err != nil {
			return err
		}
		hasSource := false
		for _, value := range options.Declarations {
			hasSource = hasSource || value == "source"
		}
		if hasSource {
			if _, err := time.Parse("2006-01-02", options.SourceDate); err != nil || len(options.SourceDate) != 10 {
				return usageError("选择百家号来源说明后，sourceDate 必须为 YYYY-MM-DD")
			}
			if strings.TrimSpace(options.SourceLocation) == "" {
				return usageError("选择百家号来源说明后，必须填写 sourceLocation")
			}
		}
	}
	if err := validateDocument(input.Document); err != nil {
		return err
	}
	titleLength := len([]rune(effectiveTitle(input)))
	if input.Platform == "wechat" {
		if titleLength < 2 || titleLength > 32 {
			return usageError("微信公众号标题必须为 2-32 个字符")
		}
		for index, block := range input.Document.Blocks {
			if block.Type == "image" && strings.TrimSpace(block.MaterialID) == "" {
				return usageError(fmt.Sprintf("公众号 document.blocks[%d] 图片必须引用本客户素材库的 materialId；网络图片请先导入素材库", index))
			}
		}
	}
	if input.Platform == "toutiao" && titleLength > 30 {
		return usageError("头条号 document.title 不能超过 30 个字符")
	}
	if input.Platform == "baijia" && titleLength > 64 {
		return usageError("百家号 document.title 不能超过 64 个字符")
	}
	if input.Platform == "sohu" && (titleLength < 5 || titleLength > 72) {
		return usageError("搜狐号 document.title 必须为 5-72 个字符")
	}
	if input.Platform == "netease" && (titleLength < 5 || titleLength > 64) {
		return usageError("网易号 document.title 必须为 5-64 个字符")
	}
	if requiresCover(input.Platform) && strings.TrimSpace(input.CoverPath) == "" {
		return &cliError{code: "COVER_REQUIRED", message: "除列举网外，所有平台必须通过 coverPath 提供封面图片", suggestion: "在 coverPath 中填写现有封面图片的绝对路径"}
	}
	if requiresCover(input.Platform) && !filepath.IsAbs(input.CoverPath) {
		return usageError("coverPath 必须是绝对路径")
	}
	if requiresCover(input.Platform) {
		info, err := os.Stat(input.CoverPath)
		if err != nil || info.IsDir() {
			return &cliError{code: "COVER_NOT_FOUND", message: "找不到封面文件：" + input.CoverPath, suggestion: "传入当前电脑上的封面绝对路径"}
		}
	}
	if input.Platform == "zhihu" {
		hasTopic := false
		for _, tag := range input.Document.Tags {
			hasTopic = hasTopic || strings.TrimFunc(tag, func(r rune) bool { return unicode.IsSpace(r) || r == '#' || r == '＃' }) != ""
		}
		if !hasTopic {
			return &cliError{code: "ZHIHU_TOPICS_REQUIRED", message: "知乎必须提供至少一个有效话题，并确认在文章话题栏选中", suggestion: "填写 document.tags，正文中的 #话题不能代替原生话题选择"}
		}
	}
	return nil
}

func validateDouyinPhotos(document articleDocument) error {
	parts := []string{}
	images := 0
	for _, block := range document.Blocks {
		switch block.Type {
		case "image":
			images++
			if block.MaterialID == "" {
				return usageError("图文配图须来自当前客户素材库")
			}
		case "heading", "paragraph", "quote":
			parts = append(parts, strings.TrimSpace(block.Text))
		case "list":
			items := []string{}
			for index, item := range block.Items {
				prefix := "- "
				if block.Ordered {
					prefix = fmt.Sprintf("%d. ", index+1)
				}
				items = append(items, prefix+strings.TrimSpace(item))
			}
			parts = append(parts, strings.Join(items, "\n"))
		}
	}
	tags := []string{}
	seen := map[string]bool{}
	for _, tag := range document.Tags {
		tag = strings.TrimFunc(tag, func(r rune) bool { return unicode.IsSpace(r) || r == '#' || r == '＃' })
		key := strings.ToLower(tag)
		if tag != "" && !seen[key] {
			tags = append(tags, "#"+tag)
			seen[key] = true
		}
		if len(tags) == 5 {
			break
		}
	}
	if len(tags) > 0 {
		parts = append(parts, strings.Join(tags, " "))
	}
	n := len([]rune(strings.TrimSpace(strings.Join(parts, "\n\n"))))
	if n == 0 || n > 1000 || images > 35 {
		return usageError("抖音图文描述须为 1–1000 字（含话题），含封面最多 35 张图")
	}
	return nil
}

func validateDocument(document articleDocument) error {
	if err := validateArticleLayout(document); err != nil {
		return err
	}
	if len([]rune(strings.TrimSpace(document.Title))) < 2 || len([]rune(document.Title)) > 100 {
		return usageError("document.title 必须为 2-100 个字符")
	}
	if len(document.Blocks) == 0 || len(document.Blocks) > 120 {
		return usageError("document.blocks 必须包含 1-120 个正文块")
	}
	if len([]rune(document.Summary)) > 120 {
		return usageError("document.summary 不能超过 120 个字符")
	}
	if len(document.Tags) > 9 {
		return usageError("document.tags 最多 9 个")
	}
	for index, block := range document.Blocks {
		switch block.Type {
		case "paragraph", "quote":
			if strings.TrimSpace(block.Text) == "" {
				return usageError(fmt.Sprintf("document.blocks[%d].text 不能为空", index))
			}
		case "heading":
			if strings.TrimSpace(block.Text) == "" || (block.Level != 2 && block.Level != 3) {
				return usageError(fmt.Sprintf("document.blocks[%d] 只能使用 level=2 或 level=3 的小标题", index))
			}
		case "list":
			if len(block.Items) == 0 || len(block.Items) > 30 {
				return usageError(fmt.Sprintf("document.blocks[%d].items 必须包含 1-30 项", index))
			}
			for _, item := range block.Items {
				if strings.TrimSpace(item) == "" {
					return usageError(fmt.Sprintf("document.blocks[%d].items 不能包含空项", index))
				}
			}
		case "divider":
		case "image":
			if strings.TrimSpace(block.MaterialID) == "" && !strings.HasPrefix(block.Src, "https://") && !strings.HasPrefix(block.Src, "http://") {
				return usageError(fmt.Sprintf("document.blocks[%d] 必须有本客户素材库的 materialId 或 http(s) 图片地址 src", index))
			}
			if len([]rune(block.Alt)) > 200 || len([]rune(block.Caption)) > 200 {
				return usageError(fmt.Sprintf("document.blocks[%d] 图片描述和图注最多 200 个字符", index))
			}
		default:
			return usageError(fmt.Sprintf("document.blocks[%d].type 不支持：%s", index, block.Type))
		}
	}
	return nil
}

func validateArticleLayout(document articleDocument) error {
	if layout := document.WechatLayout; layout != nil {
		themes := map[string]bool{"moyu-green": true, "red-white": true, "graphite-minimal": true, "zen-whitespace": true, "moyu-ticket": true, "olive-journal": true}
		if !themes[layout.Theme] || (layout.Version != nil && *layout.Version != 1) {
			return usageError("document.wechatLayout 需要有效的内置主题，version 仅支持 1")
		}
		if layout.FontSize != nil && (*layout.FontSize < 15 || *layout.FontSize > 18) {
			return usageError("document.wechatLayout.fontSize 必须为 15-18")
		}
		if layout.LineHeight != nil && (*layout.LineHeight < 1.6 || *layout.LineHeight > 2.2) {
			return usageError("document.wechatLayout.lineHeight 必须为 1.6-2.2")
		}
		if layout.ParagraphSpacing != nil && (*layout.ParagraphSpacing < 12 || *layout.ParagraphSpacing > 32) {
			return usageError("document.wechatLayout.paragraphSpacing 必须为 12-32")
		}
		if len([]rune(strings.TrimSpace(layout.Eyebrow))) > 32 {
			return usageError("document.wechatLayout.eyebrow 最多 32 字")
		}
	}
	for index, block := range document.Blocks {
		if block.Type != "paragraph" && block.Type != "quote" && (block.Card != nil || len(block.Emphasis) > 0) {
			return usageError(fmt.Sprintf("document.blocks[%d] 仅正文和引用支持 card / emphasis", index))
		}
		if card := block.Card; card != nil {
			if (card.Kind != "intro" && card.Kind != "note" && card.Kind != "takeaway") || len([]rune(strings.TrimSpace(card.Label))) > 32 {
				return usageError(fmt.Sprintf("document.blocks[%d].card 的类型或标签不正确", index))
			}
		}
		if len(block.Emphasis) > 8 {
			return usageError(fmt.Sprintf("document.blocks[%d].emphasis 最多 8 项", index))
		}
		for _, mark := range block.Emphasis {
			length := len([]rune(strings.TrimSpace(mark.Text)))
			if length == 0 || length > 120 || (mark.Style != "bold" && mark.Style != "underline" && mark.Style != "highlight") {
				return usageError(fmt.Sprintf("document.blocks[%d].emphasis 需要原文短语及 bold / underline / highlight 样式", index))
			}
		}
	}
	return nil
}

func waitForDesktop(timeout time.Duration) (json.RawMessage, error) {
	deadline := time.Now().Add(timeout)
	var last error
	for time.Now().Before(deadline) {
		response, err := send(controlRequest{Action: "status"}, 2*time.Second)
		if err == nil {
			return response, nil
		}
		last = err
		time.Sleep(500 * time.Millisecond)
	}
	return nil, &cliError{code: "DESKTOP_START_TIMEOUT", message: fmt.Sprintf("桌面端 30 秒内没有就绪：%v", last), suggestion: "手动打开 Lingxi Workspace 并查看是否有系统拦截提示"}
}

func startDesktop() error {
	var command *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		command = exec.Command("open", "-b", "com.lingxi.geo-publisher")
	case "windows":
		path := windowsDesktopExecutable()
		if path == "" {
			return &cliError{code: "DESKTOP_START_FAILED", message: "找不到 Lingxi Workspace.exe", suggestion: "请手动打开一次 Lingxi Workspace，随后 CLI 会从 discovery.json 记住实际安装位置"}
		}
		command = exec.Command(path)
	default:
		command = exec.Command("geo-publisher-desktop")
	}
	if err := command.Start(); err != nil {
		return &cliError{code: "DESKTOP_START_FAILED", message: err.Error(), suggestion: "确认 Lingxi Workspace 桌面端已安装"}
	}
	return nil
}

func desktopPathFromDiscovery(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var record struct {
		AppPath string `json:"appPath"`
	}
	if json.Unmarshal(data, &record) != nil || record.AppPath == "" {
		return ""
	}
	if info, err := os.Stat(record.AppPath); err == nil && !info.IsDir() {
		return record.AppPath
	}
	// An upgrade can rename the executable in an existing custom installation.
	if strings.EqualFold(filepath.Base(record.AppPath), "GEO Publisher.exe") {
		candidate := filepath.Join(filepath.Dir(record.AppPath), "Lingxi Workspace.exe")
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

func windowsDesktopExecutable() string {
	if path := desktopPathFromDiscovery(discoveryPath()); path != "" {
		return path
	}
	local := os.Getenv("LOCALAPPDATA")
	for _, directory := range []string{"Lingxi Workspace", "GEO Publisher", "geo-publisher-desktop"} {
		for _, executable := range []string{"Lingxi Workspace.exe", "GEO Publisher.exe"} {
			candidate := filepath.Join(local, "Programs", directory, executable)
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate
			}
		}
	}
	programs := filepath.Join(local, "Programs")
	found := ""
	_ = filepath.Walk(programs, func(path string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() {
			return nil
		}
		if strings.EqualFold(info.Name(), "Lingxi Workspace.exe") || strings.EqualFold(info.Name(), "GEO Publisher.exe") {
			found = path
			return filepath.SkipAll
		}
		return nil
	})
	return found
}

func doctor() json.RawMessage {
	result := map[string]any{
		"cliVersion": version,
		"profile":    cliProfile(),
		"exposure":   map[string]any{"purpose": "WorkBuddy production control", "developerCommandsIncluded": isDevelopmentBuild()},
		"os":         runtime.GOOS,
		"arch":       runtime.GOARCH,
	}
	if isDevelopmentBuild() {
		result["dataDirectory"] = dataDirectory()
		result["controlEndpoint"] = controlEndpoint()
		result["tokenFile"] = tokenPath()
		result["discoveryFile"] = discoveryPath()
	}
	var discovery map[string]any
	if data, err := os.ReadFile(discoveryPath()); err == nil && json.Unmarshal(data, &discovery) == nil {
		result["discoveryReadable"] = true
		if isDevelopmentBuild() {
			result["discovery"] = discovery
		}
		if appVersion, ok := discovery["appVersion"].(string); ok {
			result["versionMatch"] = appVersion == version
		}
	} else {
		result["discoveryReadable"] = false
	}
	if isDevelopmentBuild() {
		if _, err := os.Stat(tokenPath()); err == nil {
			result["tokenFileReadable"] = true
		} else {
			result["tokenFileReadable"] = false
			result["tokenFileError"] = err.Error()
		}
	}
	if response, err := send(controlRequest{Action: "status"}, 2*time.Second); err == nil {
		result["desktopConnected"] = true
		if isDevelopmentBuild() {
			result["desktop"] = json.RawMessage(response)
		}
	} else {
		result["desktopConnected"] = false
		result["desktopError"] = err.Error()
	}
	return mustJSON(result)
}

func readDiscovery() json.RawMessage {
	data, err := os.ReadFile(discoveryPath())
	if err != nil {
		return mustJSON(map[string]any{"found": false, "path": discoveryPath(), "error": err.Error()})
	}
	var record any
	if err := json.Unmarshal(data, &record); err != nil {
		return mustJSON(map[string]any{"found": false, "path": discoveryPath(), "error": err.Error()})
	}
	return mustJSON(map[string]any{"found": true, "path": discoveryPath(), "record": record})
}

func instructions() json.RawMessage {
	return mustJSON(map[string]any{
		"version":  version,
		"profile":  cliProfile(),
		"audience": "WorkBuddy",
		"workflow": []string{
			"Run doctor and start the desktop when it is not connected",
			"For a customer-specific task run project list, select the unique exact-name match with project select, then verify project current",
			"If no current project exists and the user asks to create one, collect the customer profile, show a summary, obtain explicit confirmation, then run project create with confirmCreate=true",
			"Run project current and use its exact project.id for every article request",
			"Run validate with the exact article JSON",
			"Use fill for preview or any request that says not to publish",
			"Use publish only after explicit user authorization and confirmPublish=true; WeChat always uses fill to save and read back a draft, never publish or send to followers",
			"Process platforms serially and preserve every structured result",
			"Lieju always uses fill and returns pending_manual after filling and requesting captcha; the USER completes verification and submits; never automate captcha or click submit even if the user asks for all-platform publishing",
			"Report publish status=success as confirmed submission, not necessarily review approval; screenshotPath=null or screenshotStatus=unavailable only means screenshot evidence is missing and must not downgrade success",
			"A later inspect can open a fresh editor and same-title drafts may coexist with published articles; reconcile conflicts against content list <projectId> distribution for the matching platform, article and task time, never automatically republish",
			"Never republish automatically when status=result_uncertain; reconcile first",
			"After a confirmed Douyin publish click with no receipt yet, the desktop automatically checks the original work. Read the same distribution record for updates and report douyinWork.state accurately",
			"Before generating an article, list topics with auto-selectable=true and reserve exactly one topic with a unique task id",
			"Generate each requested platform article independently from the same reserved topic and evidence, with the same topicId, coreQuestion and directAnswer; use geo-article-writer platform-rules.md",
			"All platforms includes douyin; preserve explicitly selected platforms and existing schedules. For douyin use one contentType per task, image_text or article; writing alone does not authorize filling or publishing",
			"For new Douyin writing without an explicit format, use project.publishingDefaults.douyin.contentType from project current, or article when unset. Pass the saved format in CLI fill and publish requests",
			"Save one article per platform; only after every requested article is saved call topic use once, then report each platform and article id; on failure release the topic and reuse already-saved packages instead of creating duplicates",
			"For a long-running subject create a topic variant instead of reusing the same title or body",
			"Before using image materials, run material pending; analyze each returned local image once through material get and material analyze, then reuse the saved index",
			"Search material summaries and facts through content list filters; do not scan the whole local content database",
			"WeChat API credentials are configured in the desktop current project's platform account settings; browser login does not configure or prove API access; never request AppSecret in chat or article JSON",
		},
		"douyinContentTypes":        []string{"image_text", "article"},
		"platformOrder":             []string{"baijia", "toutiao", "zhihu", "penguin", "sohu", "netease", "wechat", "lieju", "douyin"},
		"draftOnlyPlatforms":        []string{"wechat"},
		"manualSubmitOnlyPlatforms": []string{"lieju"},
		"platformNames": map[string]string{
			"百家号": "baijia", "头条号": "toutiao", "知乎": "zhihu",
			"企鹅号": "penguin", "搜狐号": "sohu", "网易号": "netease", "微信公众号": "wechat", "列举网": "lieju", "抖音": "douyin",
		},
	})
}

func commandSchema() json.RawMessage {
	commands := map[string]any{
		"doctor":   map[string]any{"input": nil, "sideEffect": false},
		"project":  map[string]any{"input": "project list/current/select, project create JSON with confirmCreate=true, or project update JSON", "sideEffect": "lists projects, selects one exact project, creates and selects after explicit confirmation, or updates only the current project"},
		"content":  map[string]any{"input": "content item JSON, filters, or a material file path", "sideEffect": "reads, saves, or imports content for the current customer project"},
		"material": map[string]any{"input": "pending limit, material id, or validated image analysis JSON", "sideEffect": "reads pending images and saves a one-time visual index for the current customer project"},
		"topic":    map[string]any{"input": "topic id plus task/article id or a variant JSON", "sideEffect": "reserves, releases, records use of, or creates a topic variant"},
		"validate": map[string]any{"input": "article", "sideEffect": false},
		"fill":     map[string]any{"input": "article", "sideEffect": "fills the browser editor; wechat uploads images, creates a draft and reads it back via official API; lieju fills until captcha and hands off to the user; does not publish"},
		"publish":  map[string]any{"input": "article with confirmPublish=true; wechat and lieju are not supported", "sideEffect": "real external publication", "platforms": []string{"baijia", "toutiao", "zhihu", "penguin", "sohu", "netease", "douyin"}},
	}
	if isDevelopmentBuild() {
		commands["projects"] = map[string]any{"input": nil, "sideEffect": false}
		commands["project"] = map[string]any{"input": "project profile JSON for create, import, update, export, or archive", "sideEffect": "manages customer projects"}
		commands["show"] = map[string]any{"input": nil, "sideEffect": "shows the desktop window"}
	}
	return mustJSON(map[string]any{
		"profile":  cliProfile(),
		"commands": commands,
		"article": map[string]any{
			"projectId": "required UUID from geo-publisher project current; must match the project currently selected in Lingxi Workspace",
			"platform":  []string{"baijia", "toutiao", "zhihu", "penguin", "sohu", "netease", "wechat", "lieju", "douyin"},
			"document": map[string]any{
				"title": "string; Toutiao 2-30, Baijia 2-64, Sohu 5-72, NetEase 5-64, WeChat 2-32, Lieju 5-30",
				"blocks": []map[string]any{
					{"type": "paragraph", "text": "string"},
					{"type": "heading", "level": "2 or 3", "text": "string"},
					{"type": "list", "ordered": "boolean", "items": "string[]"},
					{"type": "quote", "text": "string"},
					{"type": "divider"},
					{"type": "image", "materialId": "current project's material id; required for wechat and lieju; WeChat body images must be PNG/JPEG and are compressed below 1 MB before upload", "src": "optional http(s) image URL for other platforms", "alt": "optional string, max 200", "caption": "optional string, max 200"},
				},
				"summary": "optional string, maximum 120 characters",
				"tags":    "array, maximum 9; at least one non-empty topic required for zhihu; at least one native topic must be confirmed selected",
			},
			"coverPath":      "absolute local path to an existing image; required for all platforms except lieju; WeChat requires PNG/JPEG under 10 MB",
			"confirmPublish": "must be true for publish",
			"platformOptions": map[string]any{
				"penguin": map[string]any{"imageAiDeclaration": "optional: all when all images shown in the declaration are AI-generated, or none when none are; omit when unknown or mixed and handle the declaration in the account"},
				"douyin":  map[string]any{"contentType": "required: image_text or article", "musicMode": "auto searches for rhythmic manufacturing accompaniment and rotates recent tracks; manual uses musicQuery", "musicQuery": "Supply a track or search keywords when explicitly requested. Publishing either format requires verified music.", "aiGenerated": "defaults to true"},
				"lieju":   map[string]any{"defaults": "uses current project publishingDefaults.lieju", "price": "positive integer string, defaults to 1", "manualSubmitOnly": true},
				"usage":   "omit to use current project defaults; only send when the user explicitly requests a one-shot override",
				"baijia": map[string]any{
					"smartCreation": "optional array: autoPodcast, convertToDynamic; empty selects none",
					"declarations":  "optional array: aiGenerated, source; empty selects none",
					"sourceDate":    "YYYY-MM-DD; required with source", "sourceLocation": "required with source; use province / city / district",
				},
				"wechat": map[string]any{
					"title":         "optional one-shot title, 2-32 characters; prefer writing a compliant document.title",
					"author":        "optional author, maximum 16 characters; do not invent",
					"expectedAppId": "optional known account binding; never include AppSecret",
				},
			},
		},
	})
}

func platformOverview() json.RawMessage {
	names := map[string]string{
		"baijia": "百家号", "toutiao": "头条号", "zhihu": "知乎",
		"penguin": "企鹅号", "sohu": "搜狐号", "netease": "网易号", "wechat": "微信公众号", "lieju": "列举网", "douyin": "抖音创作者中心",
	}
	result := map[string]any{"supported": names, "desktopConnected": false}
	if response, err := send(controlRequest{Action: "status"}, 2*time.Second); err == nil {
		result["desktopConnected"] = true
		result["desktop"] = json.RawMessage(response)
	} else {
		result["desktopError"] = err.Error()
	}
	return mustJSON(result)
}

func readToken() (string, error) {
	data, err := os.ReadFile(tokenPath())
	if err != nil {
		return "", &cliError{code: "CONTROL_TOKEN_MISSING", message: err.Error(), suggestion: "先启动一次 Lingxi Workspace 桌面端"}
	}
	var record struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(data, &record); err != nil || len(record.Token) != 64 {
		return "", &cliError{code: "CONTROL_TOKEN_INVALID", message: "本地控制令牌无效", suggestion: "完全退出并重新启动 Lingxi Workspace"}
	}
	return record.Token, nil
}

func dataDirectory() string {
	if override := os.Getenv("GEO_PUBLISHER_USER_DATA_DIR"); override != "" {
		return override
	}
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "windows":
		base := os.Getenv("LOCALAPPDATA")
		if base == "" {
			base = filepath.Join(home, "AppData", "Local")
		}
		return filepath.Join(base, "GEO Publisher Desktop")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "GEO Publisher Desktop")
	default:
		base := os.Getenv("XDG_DATA_HOME")
		if base == "" {
			base = filepath.Join(home, ".local", "share")
		}
		return filepath.Join(base, "geo-publisher")
	}
}

func tokenPath() string     { return filepath.Join(dataDirectory(), "control-token.json") }
func discoveryPath() string { return filepath.Join(dataDirectory(), "discovery.json") }

func controlEndpoint() string {
	if override := os.Getenv("GEO_PUBLISHER_CONTROL_ENDPOINT"); override != "" {
		return override
	}
	if endpoint := controlEndpointFromDiscovery(discoveryPath()); endpoint != "" {
		return endpoint
	}
	home, _ := os.UserHomeDir()
	sum := sha256.Sum256([]byte(home))
	key := hex.EncodeToString(sum[:])[:12]
	if runtime.GOOS == "windows" {
		return `\\.\pipe\geo-publisher-` + key
	}
	return "/tmp/geo-publisher-" + key + ".sock"
}

func controlEndpointFromDiscovery(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var record struct {
		ControlEndpoint string `json:"controlEndpoint"`
	}
	if json.Unmarshal(data, &record) != nil || !validDiscoveredControlEndpoint(record.ControlEndpoint) {
		return ""
	}
	return record.ControlEndpoint
}

func validDiscoveredControlEndpoint(endpoint string) bool {
	return validDiscoveredControlEndpointForOS(endpoint, runtime.GOOS)
}

func validDiscoveredControlEndpointForOS(endpoint string, goos string) bool {
	if _, valid := loopbackAddress(endpoint); valid {
		return true
	}
	var key string
	if goos == "windows" {
		key = strings.TrimPrefix(endpoint, `\\.\pipe\geo-publisher-`)
		if key == endpoint {
			return false
		}
	} else {
		key = strings.TrimSuffix(strings.TrimPrefix(endpoint, "/tmp/geo-publisher-"), ".sock")
		if "/tmp/geo-publisher-"+key+".sock" != endpoint {
			return false
		}
	}
	if len(key) != 12 {
		return false
	}
	for _, character := range key {
		if !strings.ContainsRune("0123456789abcdef", character) {
			return false
		}
	}
	return true
}

func randomID() string {
	buffer := make([]byte, 16)
	if _, err := rand.Read(buffer); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buffer)
}

func usageError(message string) error {
	return &cliError{code: "INVALID_ARGUMENT", message: message, suggestion: "运行 geo-publisher doctor 检查环境"}
}

func suggestionFor(code string) string {
	switch code {
	case "LOGIN_REQUIRED", "VERIFICATION_REQUIRED", "RISK_CONTROL_REQUIRED":
		return "Lingxi Workspace 已打开对应页面；请完成登录、验证或风险提示处理后重新执行同一命令一次"
	case "UNAUTHORIZED":
		return "完全退出并重新启动桌面端，再重试命令"
	case "CONTROL_REQUEST_FAILED":
		return "查看返回信息和桌面端错误提示；登录或验证码需在桌面端处理"
	default:
		return "保留完整 JSON 错误并交给 WorkBuddy 或技术支持处理"
	}
}

func mustJSON(value any) json.RawMessage {
	data, _ := json.Marshal(value)
	return data
}

func writeJSON(writer io.Writer, value any) {
	encoder := json.NewEncoder(writer)
	encoder.SetIndent("", "  ")
	_ = encoder.Encode(value)
}
