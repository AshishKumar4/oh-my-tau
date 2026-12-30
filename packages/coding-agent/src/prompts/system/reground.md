<reground>
The user asked you to reground yourself in the conversation as it was: their own words (`user`) and your answers to them (`answer`; `answer to a notice` is what you told them when a job, another agent or a lane finished), oldest first, whole and dated{% if since %}, since {{ since }}{% endif %}.{% if older %} Older messages: `session://{{ session }}/conversation?until={{ older }}`.{% endif %}
{% for record in records %}

## {{ record.when }} · {{ record.kind }}
{% if record.answered %}> Asked: {{ record.answered }}
{% endif %}{{ record.text }}
{% endfor %}
{% if focus %}

The user asks you to look at this in particular: {{ focus }}
{% endif %}

1. Read these again as they are.
2. Hold what you are doing now and your open tasks against them.
3. Correct your course where it drifted from what the user asked for, decided or corrected.
4. Tell the user in a few lines what had drifted and which of their requests are still open, then go on with the work. If nothing had drifted, say so in one line and go on.
</reground>
