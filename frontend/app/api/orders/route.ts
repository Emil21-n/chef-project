import { NextResponse } from "next/server";
import { customerGroupingKey, sanitizeOrderAnalytics } from "@/features/analytics/server";

import {
  buildCartItemKey,
  getProductOptionGroups
} from "@/entities/product/model/options";
import type {
  CheckoutDeliveryMethod,
  CheckoutOrder,
  CheckoutOrderItem
} from "@/features/checkout/model/types";
import {
  createYooKassaPayment,
  getCheckoutOrderStatus,
  getCheckoutPaymentStatus,
  getYooKassaPayment
} from "@/features/payment/server/yookassa";
import {
  buildStoredOrder,
  findOrderByNumber,
  OrderNotificationError,
  reconcileYooKassaPayment
} from "@/features/payment/server/payment-orders";
import {
  booleanValue,
  fetchFromStrapi,
  numberValue,
  stringValue,
  StrapiRequestError,
  type StrapiRecord,
  unwrapCollection,
  unwrapData,
  unwrapRecord
} from "@/shared/api/strapi";
import {
  JsonRequestBodyError,
  readJsonBody
} from "@/shared/http/read-json-body";
import type {
  Product,
  ProductOptionGroup,
  SelectedProductOption
} from "@/shared/model/restaurant";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CURRENCY = "RUB";
const SOURCE = "web";
const MAX_ITEMS = 50;
const MAX_QUANTITY = 99;
const MAX_OPTIONS_PER_ITEM = 10;
const MAX_ORDER_BODY_BYTES = 64 * 1024;
const MAX_SCHEDULE_DAYS = 30;
const DELIVERY_OPEN_MINUTES = 10 * 60;
const DELIVERY_CLOSE_MINUTES = 23 * 60;
const checkoutLocks = new Map<string, Promise<unknown>>();

type FieldErrors = Record<string, string>;

type OrderProduct = Product & {
  strapiId: string;
  documentId: string;
  sectionTitle: string;
};

type DraftItem = {
  productId: string;
  quantity: number;
  selectedOptions: SelectedProductOption[];
};

type NormalizedDraft = {
  orderNumber: string;
  customer: {
    name: string;
    phone: string;
    email: string;
  };
  delivery: {
    methodCode: CheckoutDeliveryMethod;
    methodLabel: string;
    street: string;
    house: string;
    entrance: string;
    apartment: string;
    floor: string;
    comment: string;
  };
  deliveryTime: string;
  items: DraftItem[];
  privacyAgreement: boolean;
  frontendTotalAmount: number;
};

function jsonError(message: string, status = 400, fieldErrors: FieldErrors = {}) {
  return NextResponse.json({ message, fieldErrors }, { status });
}

async function withCheckoutLock<T>(orderNumber: string, task: () => Promise<T>): Promise<T> {
  const previous = checkoutLocks.get(orderNumber) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);

  checkoutLocks.set(orderNumber, next);

  try {
    return await next;
  } finally {
    if (checkoutLocks.get(orderNumber) === next) {
      checkoutLocks.delete(orderNumber);
    }
  }
}

function readObject(value: unknown): StrapiRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as StrapiRecord)
    : null;
}

function trimString(value: unknown, maxLength = 300) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function readSelectedOptions(value: unknown) {
  if (!Array.isArray(value)) return [];

  return value.flatMap((option): SelectedProductOption[] => {
    const record = readObject(option);

    if (!record) return [];

    const groupId = trimString(record.groupId, 80);
    const optionId = trimString(record.optionId, 80);

    if (!groupId || !optionId) return [];

    return [
      {
        groupId,
        groupLabel: trimString(record.groupLabel, 120),
        optionId,
        optionLabel: trimString(record.optionLabel, 120)
      }
    ];
  });
}

function normalizeDeliveryMethod(value: unknown, label: string): CheckoutDeliveryMethod {
  if (value === "pickup" || label.toLowerCase().includes("самовывоз")) return "pickup";

  return "delivery";
}

function getDeliveryTimeError(value: string) {
  if (value === "Как можно скорее") return "";

  const match = value.match(
    /^(\d{2})\.(\d{2})\.(\d{4}), ([01]\d|2[0-3]):([0-5]\d)$/
  );

  if (!match) return "Укажите корректные дату и время доставки.";

  const [, rawDay, rawMonth, rawYear, rawHour, rawMinute] = match;
  const day = Number(rawDay);
  const month = Number(rawMonth);
  const year = Number(rawYear);
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  const dateOnly = new Date(Date.UTC(year, month - 1, day));

  if (
    dateOnly.getUTCFullYear() !== year ||
    dateOnly.getUTCMonth() !== month - 1 ||
    dateOnly.getUTCDate() !== day
  ) {
    return "Укажите корректную дату доставки.";
  }

  const minutesSinceMidnight = hour * 60 + minute;

  if (
    minutesSinceMidnight < DELIVERY_OPEN_MINUTES ||
    minutesSinceMidnight >= DELIVERY_CLOSE_MINUTES
  ) {
    return "Доставка доступна с 10:00 до 23:00.";
  }

  // Moscow has used a fixed UTC+3 offset since 2014.
  const scheduledAt = Date.UTC(year, month - 1, day, hour - 3, minute);
  const now = Date.now();

  if (scheduledAt < now - 5 * 60 * 1000) {
    return "Дата и время доставки уже прошли.";
  }

  if (scheduledAt > now + MAX_SCHEDULE_DAYS * 24 * 60 * 60 * 1000) {
    return `Заказ можно запланировать не более чем на ${MAX_SCHEDULE_DAYS} дней вперёд.`;
  }

  return "";
}

function normalizeDraft(value: unknown) {
  const errors: FieldErrors = {};
  const record = readObject(value);

  if (!record) {
    return { errors: { order: "Некорректные данные заказа." } };
  }

  const customer = readObject(record.customer);
  const delivery = readObject(record.delivery);
  const items = Array.isArray(record.items) ? record.items : [];
  const name = trimString(customer?.name, 80);
  const phone = trimString(customer?.phone, 40);
  const email = trimString(customer?.email, 160).toLowerCase();
  const phoneDigits = phone.replace(/\D/g, "");
  const deliveryLabel = trimString(delivery?.methodLabel, 160) || trimString(delivery?.method, 160);
  const methodCode = normalizeDeliveryMethod(delivery?.methodCode, deliveryLabel);
  const deliveryTime = trimString(record.deliveryTime, 120);
  const privacyAgreement = record.privacyAgreement === true;
  const orderNumber = trimString(record.orderNumber, 48).toUpperCase();
  const normalizedItems = items.flatMap((item, index): DraftItem[] => {
    const itemRecord = readObject(item);
    const productId = trimString(itemRecord?.productId, 120);
    const quantity = numberValue(itemRecord?.quantity);
    const selectedOptions = Array.isArray(itemRecord?.selectedOptions)
      ? itemRecord.selectedOptions
      : [];

    if (!productId) {
      errors[`items.${index}.productId`] = "Не удалось определить позицию заказа.";
    }

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      errors[`items.${index}.quantity`] = "Некорректное количество позиции.";
    }

    if (selectedOptions.length > MAX_OPTIONS_PER_ITEM) {
      errors[`items.${index}.selectedOptions`] = "Слишком много опций позиции.";
    }

    if (
      !productId ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_QUANTITY ||
      selectedOptions.length > MAX_OPTIONS_PER_ITEM
    ) {
      return [];
    }

    return [
      {
        productId,
        quantity,
        selectedOptions: readSelectedOptions(selectedOptions)
      }
    ];
  });

  if (!name) errors["customer.name"] = "Укажите имя.";
  if (!/^CC-\d{8}-(?:[A-F0-9]{8}|[A-F0-9]{32})$/.test(orderNumber)) {
    errors.orderNumber = "Некорректный идентификатор попытки заказа.";
  }
  if (phoneDigits.length !== 11 || !phoneDigits.startsWith("7")) {
    errors["customer.phone"] = "Введите телефон в формате +7 (000) 000-00-00.";
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors["customer.email"] = "Введите корректный email для получения чека.";
  }
  if (methodCode === "delivery") {
    if (!trimString(delivery?.street, 160)) errors["delivery.street"] = "Укажите улицу.";
    if (!trimString(delivery?.house, 40)) errors["delivery.house"] = "Укажите дом.";
  }
  if (!deliveryTime) {
    errors.deliveryTime = "Укажите время доставки.";
  } else {
    const deliveryTimeError = getDeliveryTimeError(deliveryTime);

    if (deliveryTimeError) errors.deliveryTime = deliveryTimeError;
  }
  if (!privacyAgreement) {
    errors.privacyAgreement = "Подтвердите согласие с политикой конфиденциальности.";
  }
  if (!normalizedItems.length) errors.items = "Добавьте блюда в корзину.";
  if (normalizedItems.length > MAX_ITEMS) errors.items = "Слишком много позиций в заказе.";

  if (Object.keys(errors).length) return { errors };

  const normalized: NormalizedDraft = {
    orderNumber,
    customer: {
      name,
      phone,
      email
    },
    delivery: {
      methodCode,
      methodLabel: deliveryLabel || (methodCode === "pickup" ? "Самовывоз" : "Доставка"),
      street: methodCode === "pickup" ? "" : trimString(delivery?.street, 160),
      house: methodCode === "pickup" ? "" : trimString(delivery?.house, 40),
      entrance: methodCode === "pickup" ? "" : trimString(delivery?.entrance, 40),
      apartment: methodCode === "pickup" ? "" : trimString(delivery?.apartment, 40),
      floor: methodCode === "pickup" ? "" : trimString(delivery?.floor, 40),
      comment: trimString(delivery?.comment, 500)
    },
    deliveryTime,
    items: normalizedItems,
    privacyAgreement,
    frontendTotalAmount: numberValue(record.totalAmount)
  };

  return { normalized };
}

function productOptionGroupsValue(value: unknown): ProductOptionGroup[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const groups = value.flatMap((group): ProductOptionGroup[] => {
    const groupRecord = readObject(group);

    if (!groupRecord) return [];

    const options = Array.isArray(groupRecord.options)
      ? groupRecord.options.flatMap((option): ProductOptionGroup["options"] => {
          const optionRecord = readObject(option);

          if (!optionRecord) return [];

          const id = trimString(optionRecord.id, 80);
          const label = trimString(optionRecord.label, 120);

          return id && label ? [{ id, label }] : [];
        })
      : [];
    const id = trimString(groupRecord.id, 80);
    const label = trimString(groupRecord.label, 120);

    if (!id || !label || !options.length) return [];

    return [
      {
        id,
        label,
        required: booleanValue(groupRecord.required),
        options
      }
    ];
  });

  return groups.length ? groups : undefined;
}

function mapOrderProduct(record: StrapiRecord): OrderProduct {
  const menuSection = unwrapRecord(unwrapData(record.menuSection));

  return {
    id: stringValue(record.externalId, stringValue(record.documentId, String(record.id))),
    strapiId: String(record.id || ""),
    documentId: stringValue(record.documentId),
    name: stringValue(record.name),
    weight: stringValue(record.weight),
    price: numberValue(record.price),
    description: stringValue(record.description),
    isAvailable: booleanValue(record.isAvailable, true),
    optionGroups: productOptionGroupsValue(record.optionGroups),
    sectionTitle: stringValue(menuSection.title)
  };
}

function normalizeOptions(
  product: OrderProduct,
  selectedOptions: SelectedProductOption[],
  field: string,
  errors: FieldErrors
) {
  const optionGroups = getProductOptionGroups(product);

  if (!optionGroups.length) return [];

  const normalizedOptions: SelectedProductOption[] = [];

  for (const selectedOption of selectedOptions) {
    const group = optionGroups.find((item) => item.id === selectedOption.groupId);

    if (!group) {
      errors[field] = "Выбранные параметры позиции устарели.";
      continue;
    }

    const option = group.options.find((item) => item.id === selectedOption.optionId);

    if (!option) {
      errors[field] = "Выбранные параметры позиции устарели.";
      continue;
    }

    normalizedOptions.push({
      groupId: group.id,
      groupLabel: group.label,
      optionId: option.id,
      optionLabel: option.label
    });
  }

  for (const group of optionGroups) {
    if (
      group.required &&
      !normalizedOptions.some((selectedOption) => selectedOption.groupId === group.id)
    ) {
      errors[field] = `Выберите ${group.label.toLowerCase()}.`;
    }
  }

  return normalizedOptions;
}

async function getCatalogSnapshot() {
  const productParams = new URLSearchParams({
    "sort[0]": "sortOrder:asc",
    "pagination[pageSize]": "200",
    populate: "*"
  });

  const [productsResponse, settingsResponse] = await Promise.all([
    fetchFromStrapi(`/api/products?${productParams.toString()}`),
    fetchFromStrapi("/api/site-setting")
  ]);
  const products = unwrapCollection(productsResponse).map(mapOrderProduct);
  const settings = unwrapRecord(unwrapData(settingsResponse));

  return {
    productsById: new Map(products.map((product) => [product.id, product])),
    minOrder: numberValue(settings.minOrder, 4000)
  };
}

function buildValidatedItems(
  draftItems: DraftItem[],
  productsById: Map<string, OrderProduct>
) {
  const errors: FieldErrors = {};
  const itemsByKey = new Map<string, CheckoutOrderItem & { productDocumentId: string }>();

  draftItems.forEach((item, index) => {
    const product = productsById.get(item.productId);
    const field = `items.${index}`;

    if (!product) {
      errors[`${field}.productId`] = "Позиция больше не доступна в меню.";
      return;
    }

    if (!product.isAvailable) {
      errors[`${field}.productId`] = "Позиция временно недоступна.";
      return;
    }

    const selectedOptions = normalizeOptions(
      product,
      item.selectedOptions,
      `${field}.selectedOptions`,
      errors
    );
    const cartKey = buildCartItemKey(product.id, selectedOptions);
    const existingItem = itemsByKey.get(cartKey);

    if (existingItem) {
      existingItem.quantity += item.quantity;
      existingItem.totalPrice = existingItem.quantity * existingItem.price;
      return;
    }

    itemsByKey.set(cartKey, {
      cartKey,
      productId: product.id,
      productDocumentId: product.documentId,
      name: product.name,
      sectionTitle: product.sectionTitle,
      quantity: item.quantity,
      price: product.price,
      totalPrice: product.price * item.quantity,
      selectedOptions
    });
  });

  return {
    errors,
    items: Array.from(itemsByKey.values())
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`);

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value) ?? "null";
}

function assertStoredOrder(record: StrapiRecord, expected?: CheckoutOrder) {
  const customer = readObject(record.customer);
  const delivery = readObject(record.delivery);
  const items = Array.isArray(record.items) ? record.items : [];
  const complete =
    stringValue(record.orderNumber).length > 0 &&
    stringValue(record.documentId, record.id ? String(record.id) : "").length > 0 &&
    [customer?.name, customer?.phone, customer?.email, record.deliveryTime].every(
      (value) => typeof value === "string" && value.trim().length > 0
    ) &&
    (delivery?.methodCode === "pickup" ||
      (delivery?.methodCode === "delivery" &&
        stringValue(delivery.street).trim() && stringValue(delivery.house).trim())) &&
    record.currency === CURRENCY &&
    record.privacyAgreement === true &&
    items.length > 0 &&
    items.every((value) => {
      const item = readObject(value);
      return item && stringValue(item.productId) && stringValue(item.name).trim() &&
        Number.isInteger(item.quantity) && Number(item.quantity) > 0 &&
        Number.isInteger(item.price) && Number(item.price) >= 0 &&
        item.totalPrice === Number(item.price) * Number(item.quantity) &&
        Array.isArray(item.selectedOptions);
    }) &&
    Number.isInteger(record.totalAmount) && Number(record.totalAmount) > 0 &&
    items.reduce((sum, value) => sum + numberValue(readObject(value)?.totalPrice), 0) === record.totalAmount;

  if (!complete) {
    throw new Error("Stored order is incomplete; payment creation stopped.");
  }

  if (expected) {
    const fields = ["orderNumber", "customer", "delivery", "deliveryTime", "items", "totalAmount", "currency", "privacyAgreement"] as const;
    if (fields.some((field) => canonicalJson(record[field]) !== canonicalJson(expected[field]))) {
      throw new Error("Stored order differs from validated checkout; payment creation stopped.");
    }
  }
}

function buildOrderDelivery(draft: NormalizedDraft["delivery"]) {
  return {
    method: draft.methodLabel,
    methodCode: draft.methodCode,
    methodLabel: draft.methodLabel,
    street: draft.street,
    house: draft.house,
    entrance: draft.entrance,
    apartment: draft.apartment,
    floor: draft.floor,
    comment: draft.comment
  };
}

function comparableItems(value: unknown) {
  if (!Array.isArray(value)) return [];

  return value.map((item) => {
    const record = readObject(item);

    return {
      productId: stringValue(record?.productId),
      quantity: numberValue(record?.quantity),
      selectedOptions: readSelectedOptions(record?.selectedOptions).map((option) => ({
        groupId: option.groupId,
        optionId: option.optionId
      }))
    };
  });
}

function matchesExistingDraft(record: StrapiRecord, draft: NormalizedDraft) {
  const pricingSnapshot = readObject(record.pricingSnapshot);

  return (
    stringValue(record.orderNumber) === draft.orderNumber &&
    stringValue(record.deliveryTime) === draft.deliveryTime &&
    record.privacyAgreement === draft.privacyAgreement &&
    canonicalJson({ name: readObject(record.customer)?.name, phone: readObject(record.customer)?.phone, email: readObject(record.customer)?.email }) === canonicalJson(draft.customer) &&
    canonicalJson(record.delivery) === canonicalJson(buildOrderDelivery(draft.delivery)) &&
    canonicalJson(comparableItems(record.items)) === canonicalJson(comparableItems(draft.items)) &&
    (
      draft.frontendTotalAmount <= 0 ||
      numberValue(pricingSnapshot?.frontendTotalAmount) === draft.frontendTotalAmount
    )
  );
}

async function ensureYooKassaPayment(
  savedRecord: StrapiRecord,
  savedOrder: CheckoutOrder,
  responseStatus: 200 | 201
) {
  assertStoredOrder(savedRecord);
  const orderNumber = savedOrder.orderNumber || savedOrder.id;
  const orderDocumentId = savedOrder.strapiDocumentId;

  if (!orderDocumentId) {
    throw new Error("Strapi did not return an order document id.");
  }

  const existingPayment = readObject(savedRecord.payment);
  const existingPaymentId = stringValue(existingPayment?.externalPaymentId);

  if (existingPaymentId) {
    const currentPayment = await getYooKassaPayment(existingPaymentId);
    const resumedOrder = await reconcileForCheckout(currentPayment, orderNumber);

    return NextResponse.json({ order: resumedOrder });
  }

  const yooKassaPayment = await createYooKassaPayment({
    orderNumber,
    orderDocumentId,
    customer: {
      email: savedOrder.customer.email
    },
    items: savedOrder.items,
    totalAmount: savedOrder.totalAmount
  });
  const paymentStatus = getCheckoutPaymentStatus(yooKassaPayment);
  const orderStatus = getCheckoutOrderStatus(yooKassaPayment);
  const payment = {
    provider: "yookassa" as const,
    status: paymentStatus,
    redirectUrl: yooKassaPayment.confirmation?.confirmation_url || null,
    externalPaymentId: yooKassaPayment.id,
    test: yooKassaPayment.test,
    receiptRegistration: yooKassaPayment.receipt_registration || null,
    createdAt: yooKassaPayment.created_at || savedOrder.createdAt
  };

  await fetchFromStrapi(`/api/orders/${encodeURIComponent(orderDocumentId)}`, undefined, {
    method: "PUT",
    body: JSON.stringify({
      data: {
        orderStatus,
        paymentStatus,
        paymentProvider: "yookassa",
        payment
      }
    })
  });

  savedOrder.status = orderStatus;
  savedOrder.paymentStatus = paymentStatus;
  savedOrder.payment = payment;

  if (paymentStatus === "paid") {
    savedOrder = await reconcileForCheckout(yooKassaPayment, orderNumber);
  }

  return NextResponse.json({ order: savedOrder }, { status: responseStatus });
}

async function reconcileForCheckout(
  payment: Awaited<ReturnType<typeof getYooKassaPayment>>,
  orderNumber: string
) {
  try {
    return await reconcileYooKassaPayment(payment);
  } catch (error) {
    if (error instanceof OrderNotificationError) {
      const record = await findOrderByNumber(orderNumber);

      if (record) return buildStoredOrder(record);
    }

    throw error;
  }
}

export async function POST(request: Request) {
  let body: unknown;

  try {
    body = await readJsonBody(request, MAX_ORDER_BODY_BYTES);
  } catch (error) {
    if (error instanceof JsonRequestBodyError) {
      return jsonError(error.message, error.status);
    }

    return jsonError("Некорректный JSON заказа.");
  }

  const draftResult = normalizeDraft(body);

  if (draftResult.errors || !draftResult.normalized) {
    return jsonError("Проверьте данные заказа.", 400, draftResult.errors);
  }

  try {
    const orderNumber = draftResult.normalized.orderNumber;
    const existingRecord = await findOrderByNumber(orderNumber);

    if (existingRecord) {
      return await withCheckoutLock(orderNumber, async () => {
        const freshRecord = await findOrderByNumber(orderNumber);

        if (!freshRecord || !matchesExistingDraft(freshRecord, draftResult.normalized)) {
          return jsonError("Эта попытка заказа уже использована. Повторите оформление.", 409, {
            orderNumber: "Создайте новую попытку заказа."
          });
        }

        return ensureYooKassaPayment(freshRecord, buildStoredOrder(freshRecord), 200);
      });
    }

    const { productsById, minOrder } = await getCatalogSnapshot();
    const { items, errors } = buildValidatedItems(
      draftResult.normalized.items,
      productsById
    );
    const totalAmount = items.reduce((sum, item) => sum + item.totalPrice, 0);

    if (Object.keys(errors).length) {
      return jsonError("Некоторые позиции заказа изменились.", 409, errors);
    }

    if (totalAmount < minOrder) {
      return jsonError("Сумма заказа меньше минимальной.", 409, {
        totalAmount: `Минимальная сумма заказа ${minOrder} ₽.`
      });
    }

    if (
      draftResult.normalized.frontendTotalAmount > 0 &&
      draftResult.normalized.frontendTotalAmount !== totalAmount
    ) {
      return jsonError("Стоимость заказа изменилась. Обновите корзину.", 409, {
        totalAmount: "Стоимость заказа была пересчитана по актуальному меню."
      });
    }

    const createdAt = new Date().toISOString();
    const order: CheckoutOrder = {
      id: orderNumber,
      orderNumber,
      customer: draftResult.normalized.customer,
      delivery: buildOrderDelivery(draftResult.normalized.delivery),
      deliveryTime: draftResult.normalized.deliveryTime,
      items,
      totalAmount,
      currency: CURRENCY,
      status: "created",
      paymentStatus: "unpaid",
      payment: {
        provider: "none",
        status: "unpaid",
        redirectUrl: null,
        externalPaymentId: null
      },
      privacyAgreement: draftResult.normalized.privacyAgreement,
      createdAt
    };
    return await withCheckoutLock(orderNumber, async () => {
      const existingRecord = await findOrderByNumber(orderNumber);

      if (existingRecord && !matchesExistingDraft(existingRecord, draftResult.normalized)) {
        return jsonError("Эта попытка заказа уже использована. Повторите оформление.", 409, {
          orderNumber: "Создайте новую попытку заказа."
        });
      }

      let savedRecord = existingRecord;
      let reusedExisting = Boolean(existingRecord);

      if (!savedRecord) {
        try {
          savedRecord = unwrapRecord(unwrapData(
            await fetchFromStrapi("/api/orders", undefined, {
              method: "POST",
              body: JSON.stringify({
                data: {
                  orderNumber,
                  orderStatus: "created",
                  paymentStatus: "unpaid",
                  paymentProvider: "none",
                  currency: CURRENCY,
                  totalAmount,
                  customer: order.customer,
                  delivery: order.delivery,
                  deliveryTime: order.deliveryTime,
                  items,
                  pricingSnapshot: {
                    itemSubtotal: totalAmount,
                    deliveryFee: 0,
                    discountTotal: 0,
                    minOrder,
                    frontendTotalAmount: draftResult.normalized.frontendTotalAmount,
                    validatedAt: createdAt,
                    analytics: {
                      ...sanitizeOrderAnalytics(readObject(body)?.analytics),
                      ...customerGroupingKey(order.customer)
                    }
                  },
                  privacyAgreement: order.privacyAgreement,
                  source: SOURCE,
                  payment: order.payment
                }
              })
            })
          ));
        } catch (error) {
          if (!(error instanceof StrapiRequestError) || ![400, 409].includes(error.status)) {
            throw error;
          }

          const concurrentRecord = await findOrderByNumber(orderNumber);

          if (!concurrentRecord || !matchesExistingDraft(concurrentRecord, draftResult.normalized)) {
            throw error;
          }

          savedRecord = concurrentRecord;
          reusedExisting = true;
        }
      }

      // Read the persisted snapshot before opening a payment. A successful POST
      // response alone must not hide missing buyer or item data behind the draft.
      const persistedRecord = await findOrderByNumber(orderNumber);
      if (!persistedRecord) {
        throw new Error("Saved order could not be read back; payment creation stopped.");
      }
      assertStoredOrder(persistedRecord, reusedExisting ? undefined : order);
      savedRecord = persistedRecord;
      const savedOrder = buildStoredOrder(savedRecord);

      return ensureYooKassaPayment(savedRecord, savedOrder, reusedExisting ? 200 : 201);
    });
  } catch (error) {
    if (
      error instanceof StrapiRequestError &&
      error.status === 404 &&
      error.path === "/api/orders"
    ) {
      return jsonError(
        "В глобальном Strapi еще не создана коллекция orders. Разверните схему Order перед приемом заказов.",
        502
      );
    }

    console.error("Unable to create Chef's Choice order", error);

    return jsonError("Не удалось создать заказ. Попробуйте еще раз.", 502);
  }
}
