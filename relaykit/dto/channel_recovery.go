package dto

// ChannelRecovery lives in the existing channel settings JSON. No policy
// (including a missing field in an older snapshot) inherits the system rules.
type ChannelRecovery struct {
	Mode                string         `json:"mode"`
	MaxRetries          int            `json:"max_retries"`
	MaxWait             int            `json:"max_wait"`
	BufferStream        bool           `json:"buffer_stream"`
	BufferRequiredTools bool           `json:"buffer_required_tools,omitempty"`
	Rules               []RecoveryRule `json:"rules"`
}

type RecoveryRule struct {
	Name           string         `json:"name"`
	Enabled        bool           `json:"enabled"`
	Models         []string       `json:"models"`
	Exclude        bool           `json:"exclude,omitempty"`
	Kind           string         `json:"kind"`
	Pattern        string         `json:"pattern"`
	Code           string         `json:"code,omitempty"`
	Statuses       string         `json:"statuses,omitempty"`
	FieldType      string         `json:"field_type,omitempty"`
	StructuredOnly bool           `json:"structured_only,omitempty"`
	Body           bool           `json:"body,omitempty"`
	Upstream       bool           `json:"upstream,omitempty"`
	Effect         string         `json:"effect"`
	Steps          []RecoveryStep `json:"steps"`
}

type RecoveryStep struct {
	Cooldown int    `json:"cooldown,omitempty"`
	Action   string `json:"action"`
	Channel  int    `json:"channel,omitempty"`
	Attempts int    `json:"attempts"`
	Delay    int    `json:"delay"`
	Backoff  bool   `json:"backoff,omitempty"`
	Rebuild  bool   `json:"rebuild,omitempty"`
}

func (s RecoveryStep) Wait(index int) int {
	if s.Backoff {
		return s.Delay << index
	}
	return s.Delay
}
