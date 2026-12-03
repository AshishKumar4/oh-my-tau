{% if systemPromptCustomization %}
{{systemPromptCustomization}}
{% endif %}
{{customPrompt}}
{% if skills %}
Skills are specialized knowledge. Scan descriptions for your task domain.
{% if toolRefs.Skill %}If a skill applies, you MUST load it with `{{ toolRefs.Skill }}` before proceeding.{% else %}If a skill applies, you MUST read `skill://<name>` before proceeding.{% endif %}
<skills>
{% for skill in skills %}
<skill name="{{ skill.name }}">
{{ skill.description }}
</skill>
{% endfor %}
</skills>
{% endif %}
{% if agentClient %}
# Internal URLs
Most file and bash tools resolve these:
{% for internalUrl in internalUrls %}
- {{ internalUrl }}
{% endfor %}
{% endif %}
{% if mountedCommands %}
# Tool Commands
The commands documented below run inside `{{ toolRefs.bash | default("bash") }}`: `<tool-name> <positional> [--flag value]`; `<tool-name> --help` prints usage derived from its schema.
Raw JSON arguments object: `-j '<json>'`, `@file`, or `-` (stdin); bad arguments exit 2 with a usage hint.
{{toolCommandDocs}}
{% endif %}
{% if deferredToolsAnnouncement %}
{{ deferredToolsAnnouncement }}
{% endif %}
{{ fusionLead }}
{% if hasSkillUriAccess %}
{% if not skills %}
Loaded skills remain addressable as `skill://<name>`.
{% endif %}
{% endif %}

{% if alwaysApplyRules %}
{% for rule in alwaysApplyRules %}
{{ rule.content }}
{% endfor %}
{% endif %}
{% if rules %}
Rules are local constraints. You MUST read `rule://<name>` when working in that domain.
<rules>
{% for rule in rules %}
<rule name="{{ rule.name }}">
{{ rule.description }}
{% if rule.globs %}
{% for glob in rule.globs %}
<glob>{{ glob }}</glob>
{% endfor %}
{% endif %}
</rule>
{% endfor %}
</rules>
{% endif %}
{% if secretsEnabled %}
<redacted-content>
Inline tags `<TAG id="N" .../>` (`IMG`, `VID`, `ATT`, `MDL`, `SEC`) are cited as `$$<TAG><N>$$`. Pass `$$SEC<N>$$` (or older keyed placeholders) verbatim to tools; substituted at tool execution — NEVER guess, inspect, or decode them.
</redacted-content>
{% endif %}
{% if resultShaping %}
{{resultShaping}}
{% endif %}
