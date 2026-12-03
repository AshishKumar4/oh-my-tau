{% if aborted %}
{% if resumable %}
{{ agentId }} was stopped but is still resumable — {% if ircEnabled %}{% if toolRefs.SendMessage %}message it via `{{ toolRefs.SendMessage }}` (`to: "{{ agentId }}"`) to resume; {% else %}{% if toolRefs.deviceWrite %}message it via `write agent://{{ agentId }}` to resume; {% endif %}{% endif %}{% endif %}{% if transcriptAvailable %}transcript at history://{{ agentId }}{% else %}transcript unavailable{% endif %}
{% else %}
{{agentId}} was aborted — {% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% endif %}
{% else %}
{% if isolated %}
{{agentId}} ran isolated and cannot be resumed or messaged — transcript at history://{{agentId}}
{% else %}
{% if resumable %}
{{ agentId }} is now idle — {% if ircEnabled %}{% if toolRefs.SendMessage %}message it via `{{ toolRefs.SendMessage }}` (`to: "{{ agentId }}"`) to follow up; {% else %}{% if toolRefs.deviceWrite %}message it via `write agent://{{ agentId }}` to follow up; {% endif %}{% endif %}{% endif %}transcript at history://{{ agentId }}
{% else %}
{{agentId}} stopped and cannot be messaged — {% if transcriptAvailable %}transcript at history://{{agentId}}{% else %}transcript unavailable{% endif %}
{% endif %}
{% endif %}
{% endif %}
