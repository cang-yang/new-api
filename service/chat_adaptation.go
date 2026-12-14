package service

import (
	"fmt"
	"slices"

	"github.com/QuantumNous/new-api/relaykit/dto"
)

// ChatAdaptation is owned by one attempt. Only Trace is safe to serialize.
// The original contract, effective history and assembled request are separate.
type ChatAdaptation struct {
	Request      *dto.GeneralOpenAIRequest
	Requirements *ClientRequirements
	Plan         *AdaptationBasePlan
	Trace        PresetCompileTrace
	Changed      bool
	Cancelled    bool
}

func (p *AdaptationProfile) ActivePreset(model string) *dto.SillyTavernPresetConfig {
	if p == nil || p.Preset == nil || len(p.Preset.Models) > 0 && !slices.Contains(p.Preset.Models, model) {
		return nil
	}
	return p.Preset
}

func (p *AdaptationProfile) UsesChatContext(model string) bool {
	return p != nil && (p.ActivePreset(model) != nil || p.Worldbook != nil && p.Worldbook.Enabled)
}

// ForModel must be used by both preparation and cross-channel retry checks.
func (p *AdaptationProfile) ForModel(model string) *AdaptationProfile {
	if p == nil {
		return p
	}
	preset, send, receive := p.ActivePreset(model), activeFilter(p.SendRules, model), activeFilter(p.ReceiveRules, model)
	if preset == p.Preset && send == p.SendRules && receive == p.ReceiveRules {
		return p
	}
	return NewAdaptationProfile(preset, p.Worldbook, send, receive)
}

func activeFilter(filter *dto.ResponseTextFilter, model string) *dto.ResponseTextFilter {
	if filter != nil && len(filter.Models) > 0 && !slices.Contains(filter.Models, model) {
		return nil
	}
	return filter
}

// CompileChatAdaptation is shared by live calls, draft/review stages, client
// replays and final previews. A raw upstream replay intentionally bypasses it.
func CompileChatAdaptation(profile *AdaptationProfile, original *dto.GeneralOpenAIRequest, ctx SillyTavernContext, passthrough bool) (out ChatAdaptation, err error) {
	if original == nil {
		return out, fmt.Errorf("chat adaptation requires a request")
	}
	if ctx.RequestContext != nil && ctx.RequestContext.Err() != nil {
		return out, ctx.RequestContext.Err()
	}
	out.Request = original
	selectedHistory := ctx.ChatHistory
	skipBook := profile != nil && CanSkipWorldbook(profile.Worldbook, profile.Preset)
	if ctx.AuditSendRules && profile != nil && (profile.SendRules != nil || profile.Preset != nil && profile.Preset.EnableSendRegex) {
		// Collect only rules involved in this attempt. Never parse an inactive
		// preset merely to populate an audit snapshot.
		ctx.sendReport = newSendRuleReport(profile.SendRules, nil, original.Model)
		ctx.sendReport.Explicit = ctx.ChatHistory != nil && profile.UsesChatContext(original.Model)
		defer func() {
			if err != nil {
				out.Trace.Diagnostics = newAdaptationDiagnostic()
				out.Trace.Diagnostics.recordSendRules(ctx.sendReport)
			}
		}()
	}
	profile = profile.ForModel(original.Model)
	if profile != nil {
		preset := profile.ActivePreset(original.Model)
		out.Requirements, err = SnapshotPresetClientRequirements(original, preset)
		if err != nil {
			return out, err
		}
		effective := original
		if ctx.ChatHistory != nil && profile.UsesChatContext(original.Model) {
			selected := *original
			selected.Messages = ctx.ChatHistory
			effective = &selected
		}
		filtered, bypassed, sendErr := prepareSendText(profile.SendRules, preset, effective, original.Model, ctx.sendReport)
		if sendErr != nil {
			if ctx.sendReport != nil {
				ctx.sendReport.Stopped = true
			}
			return out, newResponseStageError(FailureStagePrecompile, sendErr)
		}
		if ctx.sendReport != nil && ctx.sendReport.Text != nil {
			ctx.sendReport.Text.Filtered = countPreviewText(filtered.(*dto.GeneralOpenAIRequest).Messages, ctx.TraceText)
		}
		out.Changed = filtered != original
		if passthrough && out.Changed {
			return out, fmt.Errorf("send-side regex or explicit history requires request conversion; disable body passthrough")
		}
		out.Plan, err = buildBasePlanFromSnapshot(profile, out.Requirements.request, filtered.(*dto.GeneralOpenAIRequest))
		if err != nil {
			if preset != nil {
				if _, parseErr := preset.ParseAndValidate(); parseErr != nil {
					return out, newResponseStageError(FailureStagePreflight, parseErr)
				}
			}
			return out, newResponseStageError(FailureStagePreflight, err)
		}
		if ctx.ChatHistory != nil && profile.UsesChatContext(original.Model) {
			ctx.ChatHistory = out.Plan.Matched.Messages
		} else {
			ctx.ChatHistory = nil
		}
		if out.Changed {
			out.Request = filtered.(*dto.GeneralOpenAIRequest)
		}
		if profile.UsesChatContext(original.Model) {
			out.Request, out.Trace, err = out.Plan.compileChat(ctx, passthrough, skipBook)
			if err != nil {
				return out, err
			}
			if out.Trace.CancelledAt != "" {
				out.Request, out.Plan, out.Requirements = original, nil, nil
				out.Changed, out.Cancelled = false, true
			}
		}
		out.Trace.SendFallback = bypassed
	}
	if ctx.AuditSendRules {
		out.Trace.sendReport = ctx.sendReport
	}
	defer func() {
		if err != nil && out.Trace.ScriptResponse != nil && out.Trace.ScriptResponse.tavern != nil {
			out.Trace.ScriptResponse.tavern.Close()
		}
	}()
	if ctx.ReviewMaterial != "" && out.Trace.ReviewPlacement == "" {
		copy := *out.Request
		copy.Messages = slices.Clone(copy.Messages)
		if err = InsertReviewHistory(&copy, &out.Trace, ctx.ReviewMaterial); err != nil {
			return out, err
		}
		out.Request = &copy
	}
	if out.Requirements != nil {
		if err = SealClientRequirements(out.Requirements, out.Request, profile.ReceiveRules, out.Trace.ScriptResponse); err != nil {
			return out, err
		}
		out.Trace.History = inspectChatHistory(out.Plan, out.Request, &out.Trace, ctx.ChatHistory != nil)
		if filteredHistory := out.Plan.Matched.Messages; out.Changed {
			before := original.Messages
			if out.Trace.History.Explicit {
				before = selectedHistory
			}
			for i := range before {
				if i >= len(filteredHistory) || before[i].StringContent() != filteredHistory[i].StringContent() {
					out.Trace.History.SendChanges++
				}
			}
		}
	}
	AttachAdaptationPlan(&out.Trace, out.Plan)
	out.Trace.sendReport = nil
	return out, nil
}

func (plan *AdaptationBasePlan) compileChat(ctx SillyTavernContext, passthrough, skipWorldbook bool) (*dto.GeneralOpenAIRequest, PresetCompileTrace, error) {
	profile, effective := plan.Profile, plan.Matched
	preset := profile.ActivePreset(effective.Model)
	book := profile.Worldbook
	optional := preset == nil && skipWorldbook
	skipped := func(reason string) (*dto.GeneralOpenAIRequest, PresetCompileTrace, error) {
		warning := "worldbook skipped by the configured failure policy"
		preview := &WorldbookPreview{Phase: "skipped", BypassReason: reason, Entries: []WorldbookDecision{}, Warnings: []string{warning}}
		return effective, PresetCompileTrace{Worldbook: preview, Warnings: []string{warning}}, nil
	}
	if passthrough {
		if optional {
			return skipped("body_passthrough")
		}
		return nil, PresetCompileTrace{}, fmt.Errorf("preset or worldbook requires request conversion; disable body passthrough")
	}
	if optional && book != nil && book.Validate() != nil {
		return skipped("failure_policy")
	}
	result, trace, err := CompileWorldbook(book, preset, effective, ctx)
	if ctx.RequestContext != nil && ctx.RequestContext.Err() != nil {
		if trace.ScriptResponse != nil && trace.ScriptResponse.tavern != nil {
			trace.ScriptResponse.tavern.Close()
		}
		return nil, trace, ctx.RequestContext.Err()
	}
	if err == nil {
		return result, trace, nil
	}
	stage := AdaptationErrorStage(err)
	if optional && stage == FailureStageWorldbook {
		return skipped("failure_policy")
	}
	if (stage == FailureStagePreset || stage == FailureStageScript) &&
		profile.FailurePolicy().Mode(stage) == FailureRequestPassthrough && profile.CanCancelBeforeProvider(effective.Model) {
		return plan.Original, PresetCompileTrace{CancelledAt: stage, Warnings: []string{"entire adaptation cancelled by the configured failure policy"}}, nil
	}
	return nil, trace, err
}
