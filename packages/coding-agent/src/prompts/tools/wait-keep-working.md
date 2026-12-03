Not blocking: you have open items. Still running:
{% for job in jobs %}
- `{{ job.id }}`{% if job.label %} ({{ job.label }}){% endif %}
{% endfor %}
{% if service %}
- a service you started
{% endif %}
Each wakes you with its result when it finishes; answers you are owed arrive as messages. Work on these meanwhile:
{% for item in items %}
- {{ item }}
{% endfor %}
If everything left needs the result, end your turn (it wakes you), or call `wait` again to block until it lands.
