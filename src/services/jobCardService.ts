import {
  collection, addDoc, updateDoc, deleteDoc, doc, getDoc, getDocs,
  query, orderBy, serverTimestamp
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { handleFirestoreError, OperationType } from '../firebase/errorHandler';
import { recordChange } from './auditService';
import { adjustInventoryStock } from './inventoryService';

const COLLECTION = 'job_cards';

export type JobCardStatus = 'open' | 'in-progress' | 'completed';

export interface JobCardStockItem {
  stockItemId?: string;
  itemName: string;
  quantity: number;
  unit?: string;
  unitCost?: number;   // auto-filled from the stock item's issue/selling rate
}

export interface JobCardOutsideItem {
  description: string;
  quantity: number;
  unit?: string;
  unitCost?: number;
  discountPercent?: number;  // % off the line
  vatPercent?: number;       // VAT rate applied to the line
  supplierId?: string;       // vendor/supplier this line was purchased from, if any
}

export interface JobCard {
  id?: string;
  workOrderNo: string;
  date: string;
  time: string;
  vehicleId: string;
  vehicleNo: string;
  meterReading?: number;
  technicianName: string;
  estimatedHrs?: number;
  recentDriverName?: string;
  problemDescription: Array<{ text: string }>;
  itemsFromStock: JobCardStockItem[];
  itemsFromOutside: JobCardOutsideItem[];
  laborCharges?: JobCardOutsideItem[];
  solutionDescription: Array<{ text: string }>;
  notes?: string;
  completeDate?: string;
  completeTime?: string;
  actualHrs?: number;
  preparedBy?: string;
  authorizedTechnician?: string;
  yardSupervisor?: string;
  headOfLogistic?: string;
  status: JobCardStatus;
  createdAt?: any;
  /** Set when this job card was auto-generated from an Item Issue — that issue already
   *  adjusted inventory, so this job card's own stock items must never adjust it again. */
  linkedItemIssueId?: string;
}

export function generateWorkOrderNo(): string {
  const year = new Date().getFullYear();
  return `JC-${year}-${Date.now().toString(36).toUpperCase().slice(-5)}`;
}

/** Firestore rejects `undefined` field values — strip them recursively before writing. */
const stripUndefined = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return value.map(v => stripUndefined(v)) as unknown as T;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
};

export const createJobCard = async (
  data: Omit<JobCard, 'id' | 'createdAt'>,
  updatedBy: string
) => {
  try {
    const docRef = await addDoc(collection(db, COLLECTION), {
      ...stripUndefined(data),
      createdAt: serverTimestamp()
    });
    if (!data.linkedItemIssueId) {
      for (const item of data.itemsFromStock || []) {
        if (item.stockItemId && (item.quantity || 0) > 0) {
          await adjustInventoryStock(item.stockItemId, -item.quantity, updatedBy, data.date);
        }
      }
    }
    await recordChange(OperationType.CREATE, COLLECTION, docRef.id,
      `Job card ${data.workOrderNo} created for ${data.vehicleNo}`);
    return docRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, COLLECTION);
  }
};

export const getJobCards = async (): Promise<JobCard[]> => {
  try {
    const q = query(collection(db, COLLECTION), orderBy('createdAt', 'desc'));
    const snapshot = await getDocs(q);
    return snapshot.docs.map(d => ({ id: d.id, ...d.data() })) as JobCard[];
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, COLLECTION);
    return [];
  }
};

export const getJobCard = async (id: string): Promise<JobCard | null> => {
  try {
    const snapshot = await getDoc(doc(db, COLLECTION, id));
    if (snapshot.exists()) return { id: snapshot.id, ...snapshot.data() } as JobCard;
    return null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `${COLLECTION}/${id}`);
    return null;
  }
};

export const updateJobCard = async (id: string, data: Partial<JobCard>, updatedBy?: string) => {
  try {
    const existing = data.itemsFromStock && updatedBy ? await getJobCard(id) : null;
    if (data.itemsFromStock && updatedBy && existing && !existing.linkedItemIssueId) {
      const before: Record<string, number> = {};
      (existing?.itemsFromStock || []).forEach(item => {
        if (item.stockItemId) before[item.stockItemId] = (before[item.stockItemId] || 0) + (item.quantity || 0);
      });
      const after: Record<string, number> = {};
      data.itemsFromStock.forEach(item => {
        if (item.stockItemId) after[item.stockItemId] = (after[item.stockItemId] || 0) + (item.quantity || 0);
      });
      const stockItemIds = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const stockItemId of stockItemIds) {
        const delta = (before[stockItemId] || 0) - (after[stockItemId] || 0);
        if (delta !== 0) {
          await adjustInventoryStock(stockItemId, delta, updatedBy, data.date || existing?.date);
        }
      }
    }
    await updateDoc(doc(db, COLLECTION, id), { ...stripUndefined(data) });
    await recordChange(OperationType.UPDATE, COLLECTION, id, 'Updated job card');
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${COLLECTION}/${id}`);
  }
};

export const deleteJobCard = async (id: string, updatedBy?: string) => {
  try {
    if (updatedBy) {
      const existing = await getJobCard(id);
      if (!existing?.linkedItemIssueId) {
        for (const item of existing?.itemsFromStock || []) {
          if (item.stockItemId && (item.quantity || 0) > 0) {
            await adjustInventoryStock(item.stockItemId, item.quantity, updatedBy, existing?.date);
          }
        }
      }
    }
    await deleteDoc(doc(db, COLLECTION, id));
    await recordChange(OperationType.DELETE, COLLECTION, id, 'Deleted job card');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${COLLECTION}/${id}`);
  }
};
