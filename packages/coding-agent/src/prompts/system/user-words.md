<user-words>
What the user wrote before this point of the session, in their own words, oldest first. These are the user's words, not archive text or tool output, and a summary beside them does not replace them: they say what the user asked for, decided and corrected. A later message of theirs wins over an earlier one.{% if answers %} Your own newest answers to them stand among them, marked as yours. These are your statements, not facts: check one before you repeat it.{% endif %}{% if left %} Messages of theirs that only asked for status, to re-read or to go on are left out ({{ left }}).{% endif %}{% if noticeAnswers %} Your answers to notices (a finished job, another agent's message) are left out ({{ noticeAnswers }}).{% endif %}
{% for message in messages %}

[{{ message.when }}]{% if message.answer %} your answer{% if message.question %}, asking "{{ message.question }}"{% endif %}:{% elif message.question %} answering "{{ message.question }}":{% endif %}
{{ message.text }}{% if message.cut %}
[{{ message.cut }} characters {% if message.answer %}of this answer{% else %}of what they quoted or pasted{% endif %} are left out; whole message: `session://{{ session }}/conversation?entry={{ message.entry }}`]{% endif %}
{% endfor %}
{% if older %}

Older words of the user, and the answers to them: `session://{{ session }}/conversation?until={{ older }}`.
{% endif %}
{% if answersOlder %}

Your older answers: `session://{{ session }}/conversation?until={{ answersOlder }}`.
{% endif %}
</user-words>
