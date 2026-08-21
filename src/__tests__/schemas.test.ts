import { describe, it, expect } from 'vitest';
import { detectApifyItemType, validateApifyItem } from '../connectors/instagram/schemas.js';

describe('Instagram Zod Schemas', () => {
  describe('detectApifyItemType', () => {
    it('should detect a profile correctly', () => {
      const rawProfile = {
        id: '12345',
        username: 'testuser',
        biography: 'Software engineer and architect',
        followersCount: 1000,
        followsCount: 200,
        postsCount: 50,
      };
      expect(detectApifyItemType(rawProfile)).toBe('profile');
    });

    it('should detect a post correctly', () => {
      const rawPost = {
        id: '99999',
        shortCode: 'C_abc123',
        url: 'https://instagram.com/p/C_abc123',
        caption: 'Beautiful sunset! #sunset',
        likesCount: 150,
        commentsCount: 12,
        timestamp: '2026-08-20T19:30:00.000Z',
      };
      expect(detectApifyItemType(rawPost)).toBe('post');
    });

    it('should detect a comment correctly', () => {
      const rawComment = {
        id: 'c_11111',
        text: 'Great post!',
        ownerUsername: 'commenter_user',
        likesCount: 3,
      };
      expect(detectApifyItemType(rawComment)).toBe('comment');
    });

    it('should return unknown for unrecognized payloads', () => {
      const rawUnknown = {
        something: 'else',
        randomField: 123,
      };
      expect(detectApifyItemType(rawUnknown)).toBe('unknown');
    });
  });

  describe('validateApifyItem', () => {
    it('should validate a profile successfully and pass extra fields through', () => {
      const rawProfile = {
        id: '12345',
        username: 'testuser',
        biography: 'Software engineer and architect',
        followersCount: 1000,
        extraUnrecognizedField: 'this should be kept',
      };
      const result = validateApifyItem(rawProfile);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.type).toBe('profile');
        expect(result.data).toHaveProperty('extraUnrecognizedField', 'this should be kept');
        expect(result.data.username).toBe('testuser');
      }
    });

    it('should validate a post successfully and pass extra fields through', () => {
      const rawPost = {
        id: '99999',
        shortCode: 'C_abc123',
        caption: 'Beautiful sunset! #sunset',
        likesCount: 150,
        anotherExtraField: 42,
      };
      const result = validateApifyItem(rawPost);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.type).toBe('post');
        expect(result.data).toHaveProperty('anotherExtraField', 42);
      }
    });

    it('should handle incomplete or missing fields gracefully', () => {
      // Incomplete post (only shortcode and caption, missing id, url, likesCount, etc.)
      const rawPost: Record<string, any> = {
        shortCode: 'C_abc123',
        caption: null,
      };
      const result = validateApifyItem(rawPost);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.type).toBe('post');
        expect(result.data.shortCode).toBe('C_abc123');
        expect(result.data.caption).toBeNull();
        expect(result.data.likesCount).toBeUndefined();
      }
    });

    it('should return error for invalid item formats', () => {
      expect(validateApifyItem(null).success).toBe(false);
      expect(validateApifyItem('string').success).toBe(false);
      expect(validateApifyItem([]).success).toBe(false);
    });
  });
});
