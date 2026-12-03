{% if mixed %}
Spawned {{count}} background agent{{ "s" if not singular }}.{{scheduleFailureSummary}}
{% else %}
{% if singleCall %}
Spawned agent `{{agentId}}` (job `{{jobId}}`).
{% else %}
Spawned {{count}} background agent{{ "s" if not singular }} using {{agentLabel}}.{{scheduleFailureSummary}}
{% endif %}
{% endif %}
{% if showListing %}{% for started_agent in started %}- `{{ started_agent.agentId }}` (job `{{ started_agent.jobId }}`)
{% endfor %}{% endif %}
{% if lifecycle %}
{% if toolRefs.read %}{{ toolRefs.read }} proc:// lists jobs/services; {{ toolRefs.read }} proc://<id> inspects status/output without consuming delivery.{% endif %}{% if toolRefs.TaskStop %} `{{ toolRefs.TaskStop }}` (`task_id: "<id>"`) cancels/stops.{% else %}{% if toolRefs.deviceWrite %} write proc://<id>/kill with empty `content` cancels/stops.{% endif %}{% endif %}
Job IDs are process-local; delivered results expire shortly (~30s), unconsumed results within ~5min. Agent output/transcripts remain readable at agent://<id> / history://<id>.{% if ircEnabled %}{% if toolRefs.SendMessage %} `{{ toolRefs.SendMessage }}` messages a live agent.{% else %}{% if toolRefs.deviceWrite %} write agent://<id> messages a live agent.{% endif %}{% endif %}{% endif %}
{% endif %}
