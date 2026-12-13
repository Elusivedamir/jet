# Архитектура БД Jetson Messenger

Ниже приведён краткий обзор основных таблиц и их назначений.

| Таблица | Краткое описание |
|---------|-------------------|
| `accounts` | Хранит пользователей (id, username, hash, display_name, created_at). |
| `auth_login_limits` | Ограничения попыток входа в систему. |
| `sessions` | Токены сессий пользователей. |
| `conversations` | Идентификаторы всех диалогов (direct, group, channel). |
| `conversation_details` | Метаданные: тип, название, создатель. |
| `conversation_members` | Участники диалогов и их роли. |
| `channel_metadata` | Метаданные каналов (slug, видимость, описание). |
| `conversation_counters` | Счётчики позиций сообщений. |
| `messages` | Сообщения: payload, sender, тип, reply_to, forwarded_from. |
| `delivery_outbox` | Очередь доставки сообщений получателям. |
| `recipient_inbox` | Профили сообщений у получателей, папка (primary / business_offers). |
| `delivery_receipts` | Подтверждения чтения. |
| `message_versions` | Хранит предыдущие версии сообщений. |
| `conversation_event_log` | События изменений в диалоге (edit, delete). |
| `conversation_pins` | Пины сообщений. |
| `message_reactions` | Реакции пользователей на сообщения. |
| `message_read_receipts` | Чтение сообщений получателем. |
| `contact_requests` | Запросы в друзья. |
| `contacts` | Установленные контакты. |
| `direct_conversations` | Таблица прямых разговоров между двумя участниками. |
| `crm_customers` | CRM‑клиенты бизнеса. |
| `business_campaigns` | Рассылки и рекламные кампании. |
| `business_entitlements` | Права бизнеса на рассылку. |
| `business_campaign_dispatch_limits` | Лимиты рассылок бизнеса. |
| `platform_dispatch_controls` | Глобальный выключатель рассылок. |
| `business_campaign_jobs` | Задачи рассылки конкретного сообщения. |
| `crm_notes` | Примечания к клиентам. |
| `business_offer_preferences` | Предпочтения по бизнес‑предложениям. |
| `business_offer_preference_events` | События изменения предпочтений. |
| `business_consent_state` | Согласия пользователей на предложения. |
| `business_consent_events` | События согласий. |
| `sse_connection_leases` | Лимиты для SSE‑соединений. |

Текущая схема реализует полную бизнес‑логику чата, включая авторизацию, SSE‑подключения, лимиты, рассылки, CRM‑интеграцию и метаданные.