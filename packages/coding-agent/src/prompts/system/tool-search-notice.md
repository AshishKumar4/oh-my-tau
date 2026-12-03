<system-notice>
{% if announcement %}
{{ announcement }}
{% endif %}
{% if removed %}
No longer available; ToolSearch will not load:
{% for item in removed %}
- {{ item }}
{% endfor %}
{% endif %}
</system-notice>
