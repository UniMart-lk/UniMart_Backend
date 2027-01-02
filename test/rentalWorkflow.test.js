import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import bookings from '../src/services/booking.service.js';
import calendar from '../src/services/rentalCalendar.service.js';
import reviews from '../src/services/review.service.js';

test('only the owner can accept, reject or complete, and only the completed renter can review', async t => {
  const listing = { id: 4, title: 'Bike', status: 'ACTIVE', providerId: 7, provider: { userId: 12 },
    assets: [], bookings: [], rentalPrice: 100 };
  const booking = { id: 10, userId: 21, rentalListingId: 4, status: 'PENDING', rentalListing: listing,
    updatedAt: new Date('2030-06-01T09:00Z'), startDate: new Date('2030-06-05T09:00Z'), endDate: new Date('2030-06-06T09:00Z') };
  const notices = [];
  const stub = (object, key, fn) => {
    const old = object[key];
    object[key] = fn;
    t.after(() => { object[key] = old; });
  };
  stub(prisma.rentalBooking, 'findUnique', async () => booking);
  stub(prisma.rentalBooking, 'findMany', async () => booking.status === 'ACCEPTED' ? [booking] : []);
  stub(prisma.rentalListing, 'findFirst', async () => listing);
  const update = row => async ({where,data}) => {
    if (where.status !== row.status || where.id !== row.id) return {count:0};
    if (where.reviewedAt === null && row.reviewedAt) return {count:0};
    Object.assign(row,data);
    return {count:1};
  };
  let rating;
  const tx = {
    rentalBooking: {
      findUnique: async () => booking, updateMany: update(booking),
      findFirst: async ({where}) => where.id === booking.id && where.userId === booking.userId && where.status === booking.status ? booking : null,
    },
    rentalListing: { updateMany: update(listing) },
    notification: { create: async ({data}) => notices.push(data) },
    $queryRaw: async () => [],
    review: { create: async ({data}) => data, aggregate: async () => ({_avg:{rating:4},_count:{id:1}}) },
    providerProfile: { update: async ({data}) => {rating=data.overallRating;} },
  };
  stub(prisma, '$transaction', async fn => fn(tx));
  const change = (status,providerUserId=12) => bookings.updateBookingStatus({ bookingId:10, providerUserId, status });
  const review = userId => reviews.reviewRental(userId,10,{rating:4,comment:'Great'});
  await assert.rejects(change('ACCEPTED',21), /Only the provider/);
  await assert.rejects(change('COMPLETED'), /already changed/);
  await assert.rejects(review(21), /completed/);
  await change('REJECTED');
  assert.equal(listing.status,'ACTIVE');
  await assert.rejects(change('ACCEPTED'), /already changed/);
  booking.status = 'PENDING';
  await change('ACCEPTED');
  booking.approvedAt = booking.updatedAt;
  assert.equal(listing.status,'BOOKED');
  assert.equal(notices.at(-1).recipientId,21);
  const month = () => calendar.getPublicAvailability({rentalId:4, month:6,year:2030,timeZone:'Asia/Colombo'});
  const held = await month();
  assert.equal(held.days[0].available,false);
  assert.equal(held.days[4].available,false);
  await assert.rejects(change('REJECTED'), /already changed/);
  await assert.rejects(change('COMPLETED'), /Confirm pickup/);
  await assert.rejects(change('PICKUP',21), /Only the provider/);
  const approvedAt = booking.approvedAt;
  const pickedUp = await change('PICKUP');
  assert.equal(pickedUp.status, 'ACCEPTED');
  assert.ok(pickedUp.pickedUpAt instanceof Date);
  assert.equal(booking.approvedAt, approvedAt);
  assert.equal(listing.status, 'BOOKED');
  assert.equal(notices.at(-1).title, 'Pickup date confirmed');
  assert.equal(notices.at(-1).recipientId, 21);
  assert.equal(notices.at(-1).referenceType, 'RENTER_BOOKING');
  assert.equal(notices.at(-1).referenceId, 10);
  await assert.rejects(change('PICKUP'), /already confirmed/);
  await change('COMPLETED');
  assert.equal(listing.status,'ACTIVE');
  assert.equal((await month()).days[4].available,true);
  assert.equal(notices.at(-1).referenceType,'BOOKING_REVIEW');
  await assert.rejects(change('COMPLETED'), /already changed/);
  await assert.rejects(review(12), /completed/);
  const result = await review(21);
  assert.equal(result.transactionId,10);
  assert.equal(result.rentalListingId,4);
  await assert.rejects(review(21), { statusCode: 409 });
  assert.equal((await bookings.getBookingById({ bookingId:10, userId:21 })).canReview, false);
  // Same renter, provider and listing, but a different completed request.
  booking.id = 11;
  booking.reviewedAt = null;
  assert.equal((await bookings.getBookingById({ bookingId:11, userId:21 })).canReview, true);
  const second = await reviews.reviewRental(21,11,{rating:4,comment:'Rented again'});
  assert.equal(second.transactionId,11);
  assert.equal(second.rentalListingId,4);
  await assert.rejects(reviews.reviewRental(21,11,{rating:5}), { statusCode: 409 });
  assert.equal(result.providerId,7);
  assert.equal(rating,4);
});
