'use client';
import { useEffect, useState } from 'react';
import api from './api';
import { isAdminUser, hasOrgAccess } from './auth';

// One /api/auth/me per page load, shared by every component that asks. Login does a full
// reload, so a different user never inherits a previous user's cached answer.
let mePromise = null;

function getMe() {
  mePromise ||= api.get('/api/auth/me').then((r) => r.data.data).catch(() => { mePromise = null; return null; });
  return mePromise;
}

// false until known, so admin-only controls stay hidden rather than flash for managers/MIS.
export default function useIsAdmin() {
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    let live = true;
    getMe().then((u) => { if (live) setAdmin(isAdminUser(u)); });
    return () => { live = false; };
  }, []);
  return admin;
}

// Mirrors backend requireOrgAccess() — true for Admins, Service Accounts, and MIS staff.
export function useHasOrgAccess() {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let live = true;
    getMe().then((u) => { if (live) setAllowed(hasOrgAccess(u)); });
    return () => { live = false; };
  }, []);
  return allowed;
}
