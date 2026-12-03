<system-notice>
{% for event in events %}
Monitor `{{ event.jobId }}` ({{ event.description }}):
{{ event.text }}
{% endfor %}
These are a monitor's events, not replies from the user.
</system-notice>
