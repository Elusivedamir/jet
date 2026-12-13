# Roadmap

## Текущая задача
### Реализовать подписку через YooKassa

1. Создать модуль `payments` со следующими методами:
   - `createSubscription(userId, planId, paymentData)`
   - `getSubscriptionStatus(subscriptionId)`
   - `handleWebhook(payload, signature)`
2. Добавить эндпоинт `POST /v1/subscriptions/create`.
3. Добавить эндпоинт `GET /v1/subscriptions/:id/status`.
4. Добавить эндпоинт `POST /v1/webhooks/yookassa`.
5. Создать миграцию БД для таблицы `subscriptions`.

## Будущие задачи
- Расширить поддержку различных тарифов.
- Интеграция с системами аналитики.
- Добавление пользовательского интерфейса для управления подпиской.