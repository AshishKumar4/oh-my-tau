# Conversation of {{ title }} ({{ id }})

{% if entry %}{% if found %}One message of the conversation, whole.{% else %}Entry `{{ entry }}` holds neither the user's own words nor an answer to them.{% endif %}{% else %}{{ users }} messages from the user and {{ answers }} answers, oldest first, whole. `user` is the user's own words; `answer` is the agent's text that ended a turn, asked the user something, or was the last the user read before writing again.{% if last %} Newer messages: `session://{{ id }}/conversation?after={{ last }}`.{% endif %}{% endif %}
{% for record in records %}

## {{ record.when }} · {{ record.kind }} · {{ record.entry }}
{% if record.answered %}
> Asked: {{ record.answered }}
{% endif %}
{{ record.text }}
{% if record.asked %}
> Asks: {{ record.asked }}
{% endif %}
{% endfor %}
