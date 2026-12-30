# Conversation of {{ title }} ({{ id }})

{% if entry %}{% if found %}One message of the conversation, whole.{% else %}Entry `{{ entry }}` holds neither the user's own words nor an answer to them.{% endif %}{% else %}{{ users }} messages from the user and {{ answers }} answers, oldest first, whole. `user` is the user's own words; `answer` is the agent's first text after them that ended a turn, asked the user something, or was the last the user read before writing again, and every question to the user.{% if notices %} `answer to a notice` is what the agent told the user when a turn something else started ended: a background job's result, another agent's message, a lane that finished. Without them: `?notices=0`.{% else %} Answers to what else started a turn are left out (`?notices=0`).{% endif %} The answers hold the agent's own decisions and explanations as the user read them.{% if last %} Newer messages: `session://{{ id }}/conversation?after={{ last }}`.{% endif %}{% endif %}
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
