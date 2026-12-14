package service

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/MoeForge/moejs"
	"github.com/QuantumNous/new-api/common"
)

// This is deliberately separate from task plugins: it exposes no Go objects,
// credentials, network, filesystem, timers, or reusable module globals.
// Only immutable compiled code may eventually be cached, never a loaded realm.
const maxPresetScriptSource = 128 << 10

// SPreset hooks are already embedded in a bounded preset document. Downloaded
// Tavern modules have a separate per-file and graph budget.
const maxPresetHookBytes = 512 << 10

var presetScriptSlots = make(chan struct{}, 2)

// Only these host-defined fields may leave the isolated VM. Exception messages,
// thrown values, function names and complete stacks may contain client data.
type presetScriptFailure struct {
	Kind         string `json:"kind"`
	Hook         string `json:"hook,omitempty"`
	Reason       string `json:"reason,omitempty"`
	SourceBytes  int    `json:"source_bytes,omitempty"`
	ModuleLine   int    `json:"module_line,omitempty"`
	ModuleColumn int    `json:"module_column,omitempty"`
}

func (e *presetScriptFailure) Error() string {
	switch e.Reason {
	case "source_size":
		return fmt.Sprintf("preset hook source is %d bytes; maximum is %d bytes", e.SourceBytes, maxPresetHookBytes)
	case "empty_source":
		return "enabled preset hook has no script"
	}
	if e.Reason == "metadata_limit" {
		return "preset request metadata exceeded its request-scoped limit"
	}
	return "preset script raised " + e.Kind
}

func PresetScriptFailureDetails(err error) *presetScriptFailure {
	var detail *presetScriptFailure
	if !errors.As(err, &detail) {
		return nil
	}
	return detail
}

func presetScriptHookError(hook string, err error) error {
	if detail := PresetScriptFailureDetails(err); detail != nil {
		copy := *detail
		copy.Hook = hook
		err = &copy
	}
	return fmt.Errorf("%s: %w", hook, err)
}

var presetScriptFrame = regexp.MustCompile(`\(preset-hook\.js:([0-9]+):([0-9]+)\)`)

//go:embed preset_data_host.js
var presetDataHostSource string

//go:embed preset_history_view.js
var presetHistoryViewSource string

type presetDataHost struct {
	requestContext   context.Context
	Settings         json.RawMessage            `json:"settings"`
	Metadata         json.RawMessage            `json:"metadata"`
	MetadataLimit    int                        `json:"metadata_limit"`
	Client           json.RawMessage            `json:"-"`
	ToolSelection    *presetScriptToolSelection `json:"-"`
	HistoryMode      string                     `json:"history_mode,omitempty"`
	RegistryControls json.RawMessage            `json:"registry_controls,omitempty"`
	HistoryEnd       int                        `json:"history_end,omitempty"`
	User             string                     `json:"user,omitempty"`
	Char             string                     `json:"char,omitempty"`
}

func runPresetScript(source string, input any, target any, deadline time.Time) error {
	return runPresetScriptWithHost(source, input, target, deadline, nil)
}

func runPresetScriptWithHost(source string, input any, target any, deadline time.Time, host *presetDataHost) error {
	return runWrappedPresetHook(source, "", "", input, target, deadline, host)
}

func runWrappedPresetHook(source, prefix, suffix string, input any, target any, deadline time.Time, host *presetDataHost) error {
	if len(source) > maxPresetHookBytes {
		return &presetScriptFailure{Kind: "SourceLimit", Reason: "source_size", SourceBytes: len(source)}
	}
	source = strings.TrimRight(strings.TrimSpace(source), "; \r\n\t")
	if source == "" {
		return &presetScriptFailure{Kind: "EmptyScript", Reason: "empty_source"}
	}
	source = prefix + source + suffix
	budget := 300 * time.Millisecond
	if !deadline.IsZero() {
		budget = min(budget, time.Until(deadline))
	}
	if budget <= 0 {
		return fmt.Errorf("preset script execution deadline exceeded")
	}
	expires := time.Now().Add(budget)
	admission := time.NewTimer(budget)
	defer admission.Stop()
	ctx := context.Background()
	if host != nil && host.requestContext != nil {
		ctx = host.requestContext
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case presetScriptSlots <- struct{}{}:
		defer func() { <-presetScriptSlots }()
	case <-admission.C:
		return fmt.Errorf("preset script runtime is busy")
	case <-ctx.Done():
		return ctx.Err()
	}
	inputData, err := common.Marshal(input)
	if err != nil {
		return fmt.Errorf("preset script input is invalid or exceeds 8 MiB")
	}
	callHost := host
	if host != nil {
		copy := *host
		// Metadata may legitimately hold a request-local context snapshot.
		// Scale to the serialized input, never beyond the existing 8 MiB
		// boundary. Preserve the allowance across this request's hooks only.
		copy.MetadataLimit = min(maxFilteredResponseBytes, max((256<<10)+len(inputData), host.MetadataLimit))
		callHost = &copy
	}
	inputJSON, err := common.Marshal(map[string]any{"input": json.RawMessage(inputData), "host": callHost})
	if err != nil || len(inputJSON) > maxFilteredResponseBytes {
		return fmt.Errorf("preset script input is invalid or exceeds 8 MiB")
	}
	// JSON is the boundary in both directions: no mutable Go values cross it.
	// Console calls are inert; logging arbitrary messages would expose chat data.
	hostSource := presetDataHostSource
	if callHost != nil && callHost.HistoryMode != "" {
		hostSource += presetHistoryViewSource
		hostSource += historyExtension(callHost.HistoryMode)
	}
	module, err := moejs.Compile("preset-hook.js", hostSource+`
const console = Object.freeze({log(){}, warn(){}, error(){}, debug(){}, info(){}});
export function run(serialized) {
  const envelope = JSON.parse(serialized);
  const input = envelope.input;
  if (envelope.host?.registry_controls) seedRegistryControls(envelope.host);
  const history = envelope.host?.history_mode ? presetHistoryView(input.client, envelope.host) : null;
  const metadata = envelope.host ? createPresetDataHost(envelope.host.settings, envelope.host.metadata, {}, envelope.host.metadata_limit, history?.chat) : null;
  const serialize = result => {
    history?.restoreOpening?.(result);
    const output = JSON.stringify({result, metadata: metadata ? metadata() : null});
    if (typeof output !== 'string' || output.length > 8388608)
      throw new TypeError('Invalid hook result');
    return output;
  };
  const result = (`+source+`)(input);
  return result && typeof result.then === 'function'
    ? Promise.resolve(result).then(serialize) : serialize(result);
}
export function reject(value) { throw value; }`)
	if err != nil || len(module.Requests()) != 0 {
		return fmt.Errorf("preset script could not compile as an isolated function expression")
	}
	runtime := moejs.NewRuntime(moejs.Options{DisableDynamicCode: true, MemoryLimit: 64 << 20})
	stopCancel := context.AfterFunc(ctx, func() { runtime.Interrupt(ctx.Err()) })
	defer stopCancel()
	budget = time.Until(expires)
	if budget <= 0 {
		return fmt.Errorf("preset script preparation exceeded its deadline")
	}
	interrupted := make(chan struct{})
	executionTimeout := errors.New("preset execution timeout")
	timer := time.AfterFunc(budget, func() {
		runtime.Interrupt(executionTimeout)
		close(interrupted)
	})
	defer func() {
		if !timer.Stop() {
			<-interrupted
		}
	}()
	if err := runtime.Load(module); err != nil {
		return fmt.Errorf("preset script initialization failed")
	}
	hook, err := module.Hook("run")
	if err != nil {
		return fmt.Errorf("preset script entry point is unavailable")
	}
	argument, err := runtime.FromGo(string(inputJSON))
	if err != nil {
		return fmt.Errorf("preset script input conversion failed")
	}
	// Call drains local promise jobs under the same interrupt and memory budget.
	// No event loop, timers, I/O, or state shared with another request is added.
	unhandled := make(map[*moejs.Object]bool)
	rejectionOverflow := false
	runtime.SetPromiseRejectionTracker(func(value moejs.Value, operation moejs.PromiseRejectionOperation) {
		if operation == moejs.PromiseRejectionHandle {
			delete(unhandled, value.AsObject())
		} else if len(unhandled) < 256 {
			unhandled[value.AsObject()] = true
		} else {
			rejectionOverflow = true
		}
	})
	defer runtime.SetPromiseRejectionTracker(nil)
	result, err := runtime.Call(hook, argument)
	if err == nil {
		if state, value, promise := moejs.PromiseResult(result); promise {
			switch state {
			case moejs.PromiseFulfilled:
				result = value
			case moejs.PromiseRejected:
				reject, hookErr := module.Hook("reject")
				if hookErr != nil {
					return fmt.Errorf("preset script rejection entry point is unavailable")
				}
				_, err = runtime.Call(reject, value)
			default:
				return fmt.Errorf("preset script returned an unresolved promise; external asynchronous APIs are unavailable")
			}
		}
	}
	if err != nil {
		if errors.Is(err, executionTimeout) {
			return fmt.Errorf("preset script execution exceeded its deadline")
		}
		if errors.Is(err, moejs.ErrMemoryLimit) {
			return fmt.Errorf("preset script execution exceeded its memory limit")
		}
		detail := &presetScriptFailure{Kind: "an unclassified exception"}
		var exception *moejs.Exception
		if errors.As(err, &exception) {
			// StackTrace does not run getters or other user code. Whitelist
			// the class and numeric location, never the error message or stack.
			stack := runtime.StackTrace(exception)
			// Only exact host-defined messages are classified; never publish
			// arbitrary exception text or guesses based on a partial match.
			if exception.Name() == "RangeError" && exception.Message() == "Request metadata limit" {
				detail.Reason = "metadata_limit"
			}
			kind, _, _ := strings.Cut(stack, ":")
			switch kind {
			case "Error", "TypeError", "ReferenceError", "RangeError", "SyntaxError", "URIError", "EvalError", "AggregateError":
				detail.Kind = kind
			}
			if _, frames, ok := strings.Cut(stack, "\n"); ok {
				if frame := presetScriptFrame.FindStringSubmatch(frames); len(frame) == 3 {
					detail.ModuleLine, _ = strconv.Atoi(frame[1])
					detail.ModuleColumn, _ = strconv.Atoi(frame[2])
				}
			}
		}
		return detail
	}
	if rejectionOverflow || len(unhandled) > 0 {
		return fmt.Errorf("preset script left an unhandled promise rejection")
	}
	value, err := runtime.ToGo(result)
	if err != nil {
		return fmt.Errorf("preset script output conversion failed")
	}
	output, ok := value.(string)
	if !ok || len(output) > maxFilteredResponseBytes {
		return fmt.Errorf("preset script output is invalid or exceeds 8 MiB")
	}
	var envelope struct {
		Result   json.RawMessage `json:"result"`
		Metadata json.RawMessage `json:"metadata"`
	}
	if err := common.Unmarshal([]byte(output), &envelope); err != nil || len(envelope.Result) == 0 {
		return fmt.Errorf("preset script returned an incompatible result")
	}
	if host != nil {
		if len(envelope.Metadata) > callHost.MetadataLimit || common.GetJsonType(envelope.Metadata) != "object" {
			return fmt.Errorf("preset request metadata exceeds its request-scoped limit or is not an object")
		}
	}
	if err := common.Unmarshal(envelope.Result, target); err != nil {
		return fmt.Errorf("preset script returned an incompatible result")
	}
	if host != nil {
		host.Metadata = envelope.Metadata
		host.MetadataLimit = callHost.MetadataLimit
	}
	return nil
}
