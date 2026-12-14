# Chef's Choice frontend

The page is rendered from the self-hosted Strapi instance on the server. For
local development, create `frontend/.env.local` outside Git:

```env
STRAPI_API_URL=http://127.0.0.1:1337
STRAPI_PUBLIC_URL=http://127.0.0.1:1337
STRAPI_API_TOKEN=your_local_strapi_api_token
```

Production uses the same server-only names in
`/etc/chef-project/frontend.env`, with
`STRAPI_PUBLIC_URL=https://chefschoice-turk.ru`. The API URL stays loopback-only
and no Strapi token is exposed to browser JavaScript.

Use a custom least-privilege Strapi token with `find` for Product,
Menu-section, Hero-slide, Contact-info, and Site-setting, plus `find`, `create`,
and `update` for Order. Do not grant public access to Order because it contains
customer data.

The same protected env file contains YooKassa and SMTP settings. If order
creation works but the manager email is not delivered, check the service log
for the sanitized `Unable to send paid order notification email` error.
