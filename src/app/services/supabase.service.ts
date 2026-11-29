import { Injectable } from '@angular/core';
import { createClient, SupabaseClient, User as SupabaseUser, Session } from '@supabase/supabase-js';
import { environment } from '../../environments/environment';
import { BehaviorSubject, Observable } from 'rxjs';

export interface Profile {
  id: string;
  email: string;
  full_name?: string;
  avatar_url?: string;
  role: 'user' | 'admin';
  is_approved: boolean;
  twitter_followers?: number;
  twitter_handle?: string;
  twitter_user_id?: string;
  twitter_access_token?: string;
  twitter_refresh_token?: string;
  is_verified?: boolean;
  balance?: number;
  total_earned?: number;
  tasks_completed?: number;
  created_at?: string;
}

export interface PlatformTask {
  id: string;
  title: string;
  image: string;
  post_link: string;
  actions: string;
  reward: number;
  boost: number;
  required_like?: boolean;
  required_comment?: boolean;
  required_repost?: boolean;
  created_at?: string;
}

@Injectable({
  providedIn: 'root'
})
export class SupabaseService {
  private supabase: SupabaseClient;
  private currentUserSubject = new BehaviorSubject<SupabaseUser | null | undefined>(undefined);
  private currentProfileSubject = new BehaviorSubject<Profile | null | undefined>(undefined);

  currentUser$ = this.currentUserSubject.asObservable();
  currentProfile$ = this.currentProfileSubject.asObservable();

  constructor() {
    this.supabase = createClient(environment.supabase.url, environment.supabase.publicKey);
    
    // Load initial session
    this.supabase.auth.getSession().then(({ data: { session } }) => {
      this.updateUserAndProfile(session?.user ?? null);
    });

    // Listen for auth changes
    this.supabase.auth.onAuthStateChange((_event, session) => {
      this.updateUserAndProfile(session?.user ?? null);
    });
  }

  get client(): SupabaseClient {
    return this.supabase;
  }

  get currentUser(): SupabaseUser | null | undefined {
    return this.currentUserSubject.value;
  }

  get currentProfile(): Profile | null | undefined {
    return this.currentProfileSubject.value;
  }

  /**
   * Manually refresh the profile data from the database
   */
  async refreshProfile() {
    const user = this.currentUser;
    if (user) {
      await this.updateUserAndProfile(user);
    }
  }

  private profileChannel: any = null;

  private async updateUserAndProfile(user: SupabaseUser | null) {
    this.currentUserSubject.next(user);
    
    // Clean up existing channel if it exists
    if (this.profileChannel) {
      this.supabase.removeChannel(this.profileChannel);
      this.profileChannel = null;
    }

    if (user) {
      // Fetch latest profile
      const { data: profile } = await this.supabase
        .from('profiles')
        .select('*')
        .eq('id', user.id)
        .single();
      
      this.currentProfileSubject.next(profile as Profile);

      // Subscribe to real-time changes for this specific user's profile
      this.profileChannel = this.supabase
        .channel(`public:profiles:id=eq.${user.id}`)
        .on('postgres_changes', { 
          event: '*', 
          schema: 'public', 
          table: 'profiles',
          filter: `id=eq.${user.id}`
        }, payload => {
          console.log('Real-time profile update received:', payload.new);
          this.currentProfileSubject.next(payload.new as Profile);
        })
        .subscribe();
    } else {
      this.currentProfileSubject.next(null);
    }
  }

  async updateProfile(id: string, updates: Partial<Profile>) {
    const { data, error } = await this.supabase
      .from('profiles')
      .update(updates)
      .eq('id', id);

    if (error) throw error;
    
    if (this.currentProfile?.id === id) {
      this.currentProfileSubject.next({ ...this.currentProfile, ...updates } as Profile);
    }
    return data;
  }

  async getUnapprovedUsers() {
    const { data, error } = await this.supabase
      .from('profiles')
      .select('*')
      .eq('is_approved', false)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data as Profile[];
  }

  async getAllRegisteredUsers() {
    const { data, error } = await this.supabase
      .from('profiles')
      .select('*')
      .eq('role', 'user')
      .eq('is_approved', true)
      .order('created_at', { ascending: false });

    if (error) throw error;

    // Deduplicate by id just in case
    const seen = new Set();
    const unique = (data as Profile[]).filter(u => {
      if (seen.has(u.id)) return false;
      seen.add(u.id);
      return true;
    });

    return unique;
  }

  async fixLegacyBalances() {
    const { data: profiles } = await this.supabase
      .from('profiles')
      .select('id, balance')
      .eq('role', 'user');

    if (profiles) {
      for (const profile of profiles) {
        const newBalance = Math.max(0, (profile.balance || 0) - 5);
        await this.supabase
          .from('profiles')
          .update({ balance: newBalance })
          .eq('id', profile.id);
      }
    }
  }

  async approveUser(userId: string) {
    // Get user email before updating
    const { data: profile } = await this.supabase
      .from('profiles')
      .select('email')
      .eq('id', userId)
      .single();

    console.log('Approving user - Profile:', profile);

    const { data, error } = await this.supabase
      .from('profiles')
      .update({ is_approved: true })
      .eq('id', userId);

    if (error) throw error;

    // Call Edge Function to confirm user email using email instead of userId
    if (profile?.email) {
      console.log('Calling confirm-email Edge Function with email:', profile.email);
      const { data: functionData, error: functionError } = await this.supabase.functions.invoke('confirm-email', {
        body: { email: profile.email }
      });

      console.log('Edge Function response:', { data: functionData, error: functionError });

      if (functionError) {
        console.error('Failed to confirm email via Edge Function:', functionError);
        // Don't throw error - user is approved even if email confirmation fails
      } else {
        console.log('Email confirmed successfully');
      }
    } else {
      console.error('No email found in profile');
    }

    return data;
  }

  async declineUser(userId: string) {
    // 1. Delete the profile row
    const { error } = await this.supabase
      .from('profiles')
      .delete()
      .eq('id', userId);

    if (error) throw error;

    // 2. Delete auth account so the user cannot log back in and reappear
    const { error: authError } = await this.supabase.functions.invoke('delete-user', {
      body: { userId }
    });

    if (authError) {
      // Log but don't throw — profile is already deleted which is the critical part
      console.warn('Could not delete auth account for declined user:', authError);
    }
  }

  /**
   * Complete removal/ban of a user.
   */
  async deleteUserAccount(userId: string) {
    // 1. Delete from profiles
    const { error: profileError } = await this.supabase
      .from('profiles')
      .delete()
      .eq('id', userId);
    
    if (profileError) throw profileError;

    // 2. Call Edge Function to delete auth account (this actually bans them from logging in)
    const { error: authError } = await this.supabase.functions.invoke('delete-user', {
      body: { userId }
    });

    if (authError) throw authError;
    
    return true;
  }

  async recordTaskCompletion(userId: string, taskId: string, reward: number) {
    const { error } = await this.supabase
      .from('user_tasks')
      .insert({
        user_id: userId,
        task_id: taskId,
        reward_amount: reward
      });
    
    if (error) {
      if (error.code === '23505') return { alreadyDone: true }; // Unique constraint violation
      throw error;
    }
    return { success: true };
  }

  async getCompletedTasks(userId: string): Promise<string[]> {
    const { data, error } = await this.supabase
      .from('user_tasks')
      .select('task_id')
      .eq('user_id', userId);
    
    if (error) {
      console.warn('Could not fetch completed tasks:', error);
      return [];
    }
    return (data || []).map((item: any) => item.task_id);
  }

  async getFullCompletedTasks(userId: string) {
    const { data, error } = await this.supabase
      .from('user_tasks')
      .select('*, task:task_id(*)')
      .eq('user_id', userId)
      .order('completed_at', { ascending: false });
    
    if (error) {
      console.warn('Could not fetch full completed tasks:', error);
      return [];
    }
    return data || [];
  }

  async profileExists(userId: string): Promise<boolean> {
    try {
      const { data, error } = await this.supabase
        .from('profiles')
        .select('id')
        .eq('id', userId)
        .single();

      return !error && !!data;
    } catch {
      return false;
    }
  }

  async uploadMedia(bucket: 'images' | 'videos', file: File): Promise<string> {
    const fileExt = file.name.split('.').pop();
    const fileName = `${Math.random().toString(36).substring(2)}_${Date.now()}.${fileExt}`;
    const filePath = `${this.currentUser?.id}/${fileName}`;

    const { error: uploadError } = await this.supabase.storage
      .from(bucket)
      .upload(filePath, file);

    if (uploadError) throw uploadError;

    const { data } = this.supabase.storage
      .from(bucket)
      .getPublicUrl(filePath);

    return data.publicUrl;
  }

  async createWithdrawal(
    amount: number,
    solanaAddress: string,
    userInfo?: { id?: string; email?: string; twitterHandle?: string }
  ) {
    let userId = userInfo?.id || this.currentUser?.id;
    let email = userInfo?.email || this.currentUser?.email;
    let twitterHandle = userInfo?.twitterHandle || this.currentProfile?.twitter_handle;

    if (!userId || !email) {
      try {
        const { data: { user } } = await this.supabase.auth.getUser();
        if (user) {
          userId = userId || user.id;
          email = email || user.email;
        }
      } catch (e) {
        console.warn('[SupabaseService] Could not fetch user from session in createWithdrawal:', e);
      }
    }

    if (!userId) {
      throw new Error('User authentication required. Please log in again.');
    }

    if (!twitterHandle) {
      try {
        const { data: profile } = await this.supabase
          .from('profiles')
          .select('twitter_handle, email')
          .eq('id', userId)
          .maybeSingle();
        if (profile) {
          twitterHandle = profile.twitter_handle || '';
          email = email || profile.email;
        }
      } catch (e) {
        console.warn('[SupabaseService] Could not fetch profile in createWithdrawal:', e);
      }
    }

    const { data, error } = await this.supabase
      .from('withdrawals')
      .insert([
        {
          user_id: userId,
          email: email || '',
          twitter_handle: twitterHandle || '',
          amount: amount,
          solana_address: solanaAddress,
          status: 'pending'
        }
      ]);

    if (error) {
      console.error('[SupabaseService] createWithdrawal error from Supabase:', error);
      throw error;
    }
    return data;
  }

  async getPendingWithdrawals() {
    const { data, error } = await this.supabase
      .from('withdrawals')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data;
  }

  async getCompletedWithdrawals() {
    const { data, error } = await this.supabase
      .from('withdrawals')
      .select('*')
      .eq('status', 'completed')
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data;
  }

  async processWithdrawal(id: string) {
    const { data, error } = await this.supabase
      .from('withdrawals')
      .update({ status: 'completed' })
      .eq('id', id);

    if (error) throw error;
    return data;
  }

  async getUserWithdrawals(userId: string) {
    const { data, error } = await this.supabase
      .from('withdrawals')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  }

  async getPlatformStats() {
    const { count: creatorsCount, error: countError } = await this.supabase
      .from('profiles')
      .select('*', { count: 'exact', head: true })
      .eq('is_approved', true)
      .eq('role', 'user');

    if (countError) console.error('Error fetching creators count', countError);

    const { data: profiles, error: sumError } = await this.supabase
      .from('profiles')
      .select('balance')
      .eq('is_approved', true)
      .eq('role', 'user');

    if (sumError) console.error('Error fetching balances', sumError);

    const totalEarnings = profiles?.reduce((sum, p) => sum + (p.balance || 0), 0) || 0;

    return {
      totalCreators: creatorsCount || 0,
      totalEarnings
    };
  }

  // --- Tasks Management ---

  async getTasks(): Promise<PlatformTask[]> {
    const { data, error } = await this.supabase
      .from('tasks')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Error fetching tasks', error);
      return [];
    }
    return data as PlatformTask[];
  }

  async createPlatformTask(task: Omit<PlatformTask, 'id' | 'created_at'>) {
    const { data, error } = await this.supabase
      .from('tasks')
      .insert([task])
      .select()
      .single();

    if (error) throw error;
    return data;
  }

  async deletePlatformTask(id: string) {
    const { error } = await this.supabase
      .from('tasks')
      .delete()
      .eq('id', id);

    if (error) throw error;
  }

}

