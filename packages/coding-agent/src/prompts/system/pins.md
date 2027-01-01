<pinned>
{% if pins %}
The user pinned what stands here, for this session and every agent working for it. It holds word for word until they unpin it: no summary, plan, brief or document replaces or renames it, and work that departs from it is wrong until the user says otherwise. Where you can do only part of it, or something else stands in for it, tell the user.
{% for pin in pins %}

[pinned {{ pin.when }}]
{{ pin.text }}
{% endfor %}
{% else %}
The user unpinned everything. What was pinned before no longer binds you.
{% endif %}
</pinned>
