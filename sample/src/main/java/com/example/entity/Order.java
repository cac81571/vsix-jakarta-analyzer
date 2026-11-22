package com.example.entity;

public class Order {
    private Long id;
    private Long customerId;
    private Long itemId;
    public Long getId() { return id; }
    public Long getItemId() { return itemId; }
    public void setCustomerId(Long customerId) { this.customerId = customerId; }
}
